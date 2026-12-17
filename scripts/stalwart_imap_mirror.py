#!/usr/bin/env python3
"""Idempotent Stalwart IMAP mirror for inbound @aitown.tv comms (M4-F8.2).

Polls `/admin-api/comms/stalwart/mirror/pending`, constructs RFC 5322 messages,
appends them idempotently into the resident's Stalwart IMAP mailbox (skipping
duplicates via `UID SEARCH HEADER Message-ID`), and acknowledges via
`/admin-api/comms/stalwart/mirror/ack`.

Security invariants:
  - Enforces `0600` (`mode & 0o177 == 0`) on `mailboxes.json` and the admin token file.
  - Refuses plain `http://` outside loopback (`validate_base_url`) and refuses
    `--allow-insecure-localhost` outside loopback (`LOOPBACK_HOSTS`).
  - Redacts mailbox passwords, admin tokens, and URL credentials from all logs,
    errors, and stdout via `redact_secrets`.
  - Always closes/logs out IMAP connections in `try...finally` (zero ResourceWarning).
"""

from __future__ import annotations

import argparse
import email.utils
import imaplib
import json
import os
import re
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from email.message import EmailMessage
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

sys.path.insert(0, str(Path(__file__).resolve().parent))

from computer_orchestrator import (  # noqa: E402
    LOOPBACK_HOSTS,
    OrchestratorError,
    load_admin_token,
    redact_secrets,
    validate_base_url,
)

DEFAULT_BASE_URL = "http://127.0.0.1:8808"
DEFAULT_MAILBOXES_PATH = "/home/mikee/mail-server/mailboxes.json"
DEFAULT_IMAP_HOST = "127.0.0.1"
DEFAULT_IMAP_PORT = 143
DEFAULT_IMAP_SSL_PORT = 993
DEFAULT_MAILBOX = "INBOX"
DEFAULT_LIMIT = 30
DEFAULT_INTERVAL_SEC = 30
PENDING_PATH = "/admin-api/comms/stalwart/mirror/pending"
ACK_PATH = "/admin-api/comms/stalwart/mirror/ack"

APPENDUID_RE = re.compile(r"\[?APPENDUID\s+\d+\s+(\d+)\]?", re.IGNORECASE)
UID_LIST_RE = re.compile(r"\b(\d+)\b")


class MirrorError(OrchestratorError):
    """Raised when mirror configuration, headers, or credentials fail validation."""


def resolve_mailboxes_path(cli_path: str | Path | None = None, environ: Mapping[str, str] | None = None) -> Path:
    env = os.environ if environ is None else environ
    raw = str(cli_path or "").strip() or str(env.get("AITOWN_MAILBOXES_PATH") or "").strip() or DEFAULT_MAILBOXES_PATH
    return Path(raw).expanduser()


def load_mailboxes(
    mailboxes_path: str | Path | None = None,
    environ: Mapping[str, str] | None = None,
) -> tuple[dict[str, dict[str, Any]], list[str]]:
    """Load `0600` mailboxes.json and return (lookup_map, secret_values)."""
    path = resolve_mailboxes_path(mailboxes_path, environ=environ)
    if not path.exists():
        raise MirrorError(f"mailboxes file not found: {path}")
    mode = path.stat().st_mode & 0o777
    if mode & 0o177:
        raise MirrorError(f"mailboxes file {path} must be 0600 (found {oct(mode)})")
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise MirrorError(f"failed to parse mailboxes file {path}: {type(exc).__name__}")

    if isinstance(raw, Mapping):
        entries = raw.get("mailboxes")
        if entries is None:
            entries = list(raw.values())
    elif isinstance(raw, list):
        entries = raw
    else:
        raise MirrorError(f"mailboxes file {path} must contain a JSON object or list")

    if not isinstance(entries, list):
        raise MirrorError(f"mailboxes entries in {path} must be a list")

    lookup: dict[str, dict[str, Any]] = {}
    secrets: list[str] = []
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        record = dict(entry)
        password = str(record.get("password") or "")
        if password:
            secrets.append(password)
        channel = record.get("channel")
        if isinstance(channel, int) and not isinstance(channel, bool):
            lookup[f"ch:{channel}"] = record
            lookup.setdefault(f"user:ch{channel:04d}", record)
        username = str(record.get("username") or "").strip().lower()
        if username:
            lookup[f"user:{username}"] = record
        primary = str(record.get("primaryEmail") or "").strip().lower()
        if primary:
            lookup[f"email:{primary}"] = record
    return lookup, secrets


def lookup_mailbox_account(
    lookup: Mapping[str, Mapping[str, Any]],
    item: Mapping[str, Any],
) -> Mapping[str, Any]:
    """Find the mailbox credentials for an inbound comm item."""
    channel = item.get("channelNumber")
    to_addr = email.utils.parseaddr(str(item.get("toAddress") or ""))[1].strip().lower()
    candidates: list[str] = []
    if isinstance(channel, int) and not isinstance(channel, bool):
        candidates.append(f"ch:{channel}")
        candidates.append(f"user:ch{channel:04d}")
    if to_addr:
        candidates.append(f"email:{to_addr}")
        local = to_addr.split("@", 1)[0]
        if local:
            candidates.append(f"user:{local}")
    for key in candidates:
        rec = lookup.get(key)
        if rec is not None:
            if not str(rec.get("username") or "").strip() or not str(rec.get("password") or ""):
                raise MirrorError(f"incomplete mailbox credentials for {key}")
            return rec
    raise MirrorError(
        f"no mailbox credentials found for channel={channel!r} to={to_addr or 'unknown'}"
    )


def _validate_header_value(name: str, raw: Any, *, required: bool = False) -> str:
    text = "" if raw is None else str(raw)
    if "\r" in text or "\n" in text or "\x00" in text:
        raise MirrorError(f"header {name} must not contain CR, LF, or NUL")
    cleaned = text.strip()
    if required and not cleaned:
        raise MirrorError(f"header {name} is required")
    return cleaned


def normalize_message_id(item: Mapping[str, Any]) -> str:
    """Return a validated RFC 5322 Message-ID (`<...>`), preferring externalId."""
    comm_id = _validate_header_value("X-AITown-Comm-Id", item.get("commId"), required=True)
    raw_ext = item.get("externalId")
    if raw_ext is not None and str(raw_ext).strip():
        ext = _validate_header_value("Message-ID", raw_ext, required=True)
        if any(ch.isspace() for ch in ext):
            raise MirrorError("Message-ID must not contain whitespace")
        if ext.startswith("<") and ext.endswith(">") and len(ext) > 2:
            return ext
        stripped = ext.strip("<>").strip()
        if not stripped:
            raise MirrorError("Message-ID must not be empty")
        return f"<{stripped}>"
    if any(ch.isspace() for ch in comm_id) or "<" in comm_id or ">" in comm_id:
        raise MirrorError("commId contains invalid characters for Message-ID")
    return f"<{comm_id}@aitown.tv>"


def _timestamp_seconds(created_at: Any) -> float | None:
    if created_at is None or isinstance(created_at, bool):
        return None
    try:
        val = float(created_at)
    except (TypeError, ValueError):
        return None
    if val <= 0:
        return None
    return val / 1000.0 if val > 1e12 else val


def build_rfc5322_message(item: Mapping[str, Any]) -> tuple[bytes, str]:
    """Build a CRLF-safe RFC 5322 message for IMAP APPEND and return (raw_bytes, message_id)."""
    comm_id = _validate_header_value("X-AITown-Comm-Id", item.get("commId"), required=True)
    from_addr = _validate_header_value("From", item.get("fromAddress"), required=True)
    to_addr = _validate_header_value("To", item.get("toAddress"), required=True)
    subject = _validate_header_value("Subject", item.get("subject"), required=False)
    message_id = normalize_message_id(item)

    sender_auth = "true" if bool(item.get("senderAuthenticated")) else "false"
    ts_sec = _timestamp_seconds(item.get("createdAt"))
    date_header = (
        email.utils.formatdate(ts_sec, localtime=False)
        if ts_sec is not None
        else email.utils.formatdate(localtime=False)
    )

    msg = EmailMessage()
    msg["From"] = from_addr
    msg["To"] = to_addr
    msg["Subject"] = subject
    msg["Date"] = date_header
    msg["Message-ID"] = message_id
    msg["X-AITown-Comm-Id"] = comm_id
    msg["X-AITown-Sender-Authenticated"] = sender_auth
    msg.set_content(str(item.get("body") or ""))
    return msg.as_bytes(), message_id


def build_imap_ssl_context(
    *,
    ca_file: str | None = None,
    allow_insecure_localhost: bool = False,
    imap_host: str = DEFAULT_IMAP_HOST,
) -> ssl.SSLContext:
    host_norm = (imap_host or "").strip().lower()
    if allow_insecure_localhost:
        if host_norm not in LOOPBACK_HOSTS:
            raise MirrorError(
                "--allow-insecure-localhost is only permitted for loopback IMAP hosts"
            )
        return ssl._create_unverified_context()
    resolved_ca = (
        (ca_file or "").strip()
        or (os.environ.get("AITOWN_IMAP_CA_FILE") or "").strip()
        or (os.environ.get("SSL_CERT_FILE") or "").strip()
        or None
    )
    return ssl.create_default_context(cafile=resolved_ca)


def _quote_imap_string(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _parse_uid_search_response(data: Sequence[Any] | None) -> int | None:
    if not data:
        return None
    uids: list[int] = []
    for chunk in data:
        if chunk is None:
            continue
        text = chunk.decode("ascii", errors="ignore") if isinstance(chunk, (bytes, bytearray)) else str(chunk)
        for token in UID_LIST_RE.findall(text):
            try:
                uid = int(token)
            except ValueError:
                continue
            if uid > 0:
                uids.append(uid)
    return max(uids) if uids else None


def _parse_appenduid(imap_conn: Any, append_data: Sequence[Any] | None) -> int | None:
    candidates: list[Any] = list(append_data or ())
    if hasattr(imap_conn, "response"):
        try:
            _, untagged = imap_conn.response("APPENDUID")
            if untagged:
                candidates.extend(untagged)
        except Exception:
            pass
    for item in candidates:
        if item is None:
            continue
        text = item.decode("ascii", errors="ignore") if isinstance(item, (bytes, bytearray)) else str(item)
        match = APPENDUID_RE.search(text)
        if match:
            return int(match.group(1))
        # `imap_conn.response("APPENDUID")` strips `[APPENDUID ...]` and leaves `<uidvalidity> <uid>`.
        parts = text.strip().split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            return int(parts[1])
    return None


def append_idempotent(
    imap_conn: Any,
    mailbox: str,
    item: Mapping[str, Any],
) -> tuple[int, bool]:
    """Append message to `mailbox` unless `Message-ID` already exists. Returns `(uid, deduplicated)`."""
    mbox = _validate_header_value("mailbox", mailbox, required=True)
    msg_bytes, message_id = build_rfc5322_message(item)

    sel_status, _ = imap_conn.select(mbox)
    if sel_status != "OK":
        raise MirrorError(f"IMAP SELECT {mbox!r} failed with status {sel_status}")

    quoted_id = _quote_imap_string(message_id)
    search_status, search_data = imap_conn.uid("SEARCH", None, "HEADER", "Message-ID", quoted_id)
    if search_status == "OK":
        existing_uid = _parse_uid_search_response(search_data)
        if existing_uid is not None:
            return existing_uid, True

    ts_sec = _timestamp_seconds(item.get("createdAt"))
    internal_date = imaplib.Time2Internaldate(ts_sec if ts_sec is not None else time.time())
    app_status, app_data = imap_conn.append(mbox, None, internal_date, msg_bytes)
    if app_status != "OK":
        raise MirrorError(f"IMAP APPEND to {mbox!r} failed with status {app_status}")

    uid = _parse_appenduid(imap_conn, app_data)
    if uid is None:
        fb_status, fb_data = imap_conn.uid("SEARCH", None, "HEADER", "Message-ID", quoted_id)
        if fb_status == "OK":
            uid = _parse_uid_search_response(fb_data)
    if uid is None:
        raise MirrorError(f"IMAP APPEND succeeded for {message_id} but UID could not be resolved")
    return uid, False


def _close_imap(imap_conn: Any) -> None:
    if imap_conn is None:
        return
    try:
        if getattr(imap_conn, "state", None) == "SELECTED":
            try:
                imap_conn.close()
            except Exception:
                pass
        try:
            imap_conn.logout()
        except Exception:
            if hasattr(imap_conn, "shutdown"):
                try:
                    imap_conn.shutdown()
                except Exception:
                    pass
    finally:
        if hasattr(imap_conn, "shutdown"):
            try:
                imap_conn.shutdown()
            except Exception:
                pass
        sock = getattr(imap_conn, "sock", None)
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass


def connect_imap(
    *,
    host: str,
    port: int,
    username: str,
    password: str,
    use_ssl: bool = False,
    starttls: bool = False,
    ca_file: str | None = None,
    allow_insecure_localhost: bool = False,
    timeout: float = 15.0,
) -> imaplib.IMAP4:
    """Open an authenticated IMAP connection; caller must close via `_close_imap`."""
    ctx = (
        build_imap_ssl_context(
            ca_file=ca_file,
            allow_insecure_localhost=allow_insecure_localhost,
            imap_host=host,
        )
        if (use_ssl or starttls)
        else None
    )
    if use_ssl:
        conn: imaplib.IMAP4 = imaplib.IMAP4_SSL(host, int(port), ssl_context=ctx, timeout=timeout)
    else:
        conn = imaplib.IMAP4(host, int(port), timeout=timeout)
    try:
        if starttls and not use_ssl:
            conn.starttls(ssl_context=ctx)
        status, _ = conn.login(username, password)
        if status != "OK":
            raise MirrorError(f"IMAP login failed for {username}: {status}")
        return conn
    except BaseException:
        _close_imap(conn)
        raise


class MirrorClient:
    """HTTP client for `/admin-api/comms/stalwart/mirror/*` (token in header only)."""

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        token: str = "",
        *,
        opener: Any = None,
        timeout: float = 30.0,
    ) -> None:
        self.base_url = validate_base_url(base_url)
        self._token = token
        self._opener = opener or urllib.request.urlopen
        self.timeout = timeout

    def _request(
        self, method: str, path: str, payload: Mapping[str, Any] | None = None
    ) -> dict[str, Any]:
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            method=method,
            headers={
                "Content-Type": "application/json",
                "X-Admin-Token": self._token,
            },
        )
        with self._opener(req, timeout=self.timeout) as resp:
            body = resp.read().decode("utf-8")
        parsed = json.loads(body) if body.strip() else {}
        if isinstance(parsed, Mapping) and parsed.get("ok") is False:
            msg = parsed.get("error") or parsed.get("reason") or "admin API returned ok=false"
            raise MirrorError(str(msg))
        return dict(parsed) if isinstance(parsed, Mapping) else {}

    def get_pending(
        self, *, channel: int | None = None, limit: int = DEFAULT_LIMIT
    ) -> dict[str, Any]:
        params: dict[str, str] = {"limit": str(max(1, min(int(limit), 100)))}
        if channel is not None:
            params["ch"] = str(int(channel))
        qs = urllib.parse.urlencode(params)
        return self._request("GET", f"{PENDING_PATH}?{qs}")

    def ack_mirrored(
        self,
        comm_id: str,
        *,
        imap_uid: int | None = None,
        mailbox: str = DEFAULT_MAILBOX,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "commId": str(comm_id).strip(),
            "mailbox": str(mailbox or DEFAULT_MAILBOX).strip() or DEFAULT_MAILBOX,
        }
        if imap_uid is not None:
            payload["imapUid"] = int(imap_uid)
        return self._request("POST", ACK_PATH, payload)


def _close_http_error(exc: BaseException) -> None:
    if isinstance(exc, urllib.error.HTTPError):
        try:
            exc.close()
        except Exception:
            pass


def mirror_once(
    client: MirrorClient,
    mailboxes_lookup: Mapping[str, Mapping[str, Any]],
    *,
    imap_host: str = DEFAULT_IMAP_HOST,
    imap_port: int | None = None,
    use_ssl: bool = False,
    starttls: bool = False,
    ca_file: str | None = None,
    allow_insecure_localhost: bool = False,
    mailbox: str = DEFAULT_MAILBOX,
    channel: int | None = None,
    limit: int = DEFAULT_LIMIT,
    dry_run: bool = False,
    secrets: Sequence[str] = (),
    connector: Callable[..., Any] = connect_imap,
) -> dict[str, Any]:
    """Fetch pending inbound items and mirror each idempotently into Stalwart IMAP."""
    resolved_port = (
        int(imap_port)
        if imap_port is not None
        else (DEFAULT_IMAP_SSL_PORT if use_ssl else DEFAULT_IMAP_PORT)
    )
    if allow_insecure_localhost and (imap_host or "").strip().lower() not in LOOPBACK_HOSTS:
        raise MirrorError("--allow-insecure-localhost is only permitted for loopback IMAP hosts")

    pending_resp = client.get_pending(channel=channel, limit=limit)
    raw_items = pending_resp.get("items")
    items = [dict(x) for x in raw_items if isinstance(x, Mapping)] if isinstance(raw_items, list) else []

    if dry_run:
        preview: list[dict[str, Any]] = []
        for item in items:
            _, msg_id = build_rfc5322_message(item)
            acct = lookup_mailbox_account(mailboxes_lookup, item)
            preview.append(
                {
                    "commId": item.get("commId"),
                    "channelNumber": item.get("channelNumber"),
                    "username": acct.get("username"),
                    "mailbox": mailbox,
                    "messageId": msg_id,
                    "action": "dry_run",
                }
            )
        return {
            "ok": True,
            "dryRun": True,
            "pendingCount": len(items),
            "mirroredCount": 0,
            "deduplicatedCount": 0,
            "errorCount": 0,
            "items": preview,
            "errors": [],
        }

    mirrored_count = 0
    deduplicated_count = 0
    results: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []

    for item in items:
        comm_id = str(item.get("commId") or "").strip()
        imap_conn: Any = None
        try:
            acct = lookup_mailbox_account(mailboxes_lookup, item)
            username = str(acct["username"])
            password = str(acct["password"])
            imap_conn = connector(
                host=imap_host,
                port=resolved_port,
                username=username,
                password=password,
                use_ssl=use_ssl,
                starttls=starttls,
                ca_file=ca_file,
                allow_insecure_localhost=allow_insecure_localhost,
            )
            uid, deduplicated = append_idempotent(imap_conn, mailbox, item)
            ack = client.ack_mirrored(comm_id, imap_uid=uid, mailbox=mailbox)
            if deduplicated:
                deduplicated_count += 1
            else:
                mirrored_count += 1
            results.append(
                {
                    "commId": comm_id,
                    "channelNumber": item.get("channelNumber"),
                    "imapUid": uid,
                    "mailbox": mailbox,
                    "deduplicated": deduplicated,
                    "alreadyMirrored": bool(ack.get("alreadyMirrored", False)),
                }
            )
        except Exception as exc:
            _close_http_error(exc)
            errors.append(
                {
                    "commId": comm_id,
                    "error": redact_secrets(f"{type(exc).__name__}: {exc}", secrets),
                }
            )
        finally:
            _close_imap(imap_conn)

    return {
        "ok": len(errors) == 0,
        "dryRun": False,
        "pendingCount": len(items),
        "mirroredCount": mirrored_count,
        "deduplicatedCount": deduplicated_count,
        "errorCount": len(errors),
        "items": results,
        "errors": errors,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Idempotent Stalwart IMAP mirror for inbound @aitown.tv comms",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--once", action="store_true", help="run one mirror pass and exit")
    parser.add_argument("--dry-run", action="store_true", help="fetch and validate without IMAP APPEND or ack")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--token-file", default=None)
    parser.add_argument("--mailboxes-path", default=None)
    parser.add_argument("--imap-host", default=DEFAULT_IMAP_HOST)
    parser.add_argument("--imap-port", type=int, default=None)
    parser.add_argument("--imap-ssl", action="store_true", help="use implicit TLS (IMAPS)")
    parser.add_argument("--starttls", action="store_true", help="upgrade plain IMAP connection with STARTTLS")
    parser.add_argument("--ca-file", default=None)
    parser.add_argument(
        "--allow-insecure-localhost",
        action="store_true",
        help="allow unverified TLS certificate only when IMAP host is loopback",
    )
    parser.add_argument("--mailbox", default=DEFAULT_MAILBOX)
    parser.add_argument("--channel", type=int, default=None)
    parser.add_argument("--limit", type=int, default=DEFAULT_LIMIT)
    parser.add_argument("--interval-sec", type=int, default=DEFAULT_INTERVAL_SEC)
    parser.add_argument("--json", action="store_true", help="print pure JSON summary to stdout")
    return parser


def _format_summary_line(summary: Mapping[str, Any]) -> str:
    return (
        f"pending={summary.get('pendingCount', 0)} "
        f"mirrored={summary.get('mirroredCount', 0)} "
        f"deduplicated={summary.get('deduplicatedCount', 0)} "
        f"errors={summary.get('errorCount', 0)}"
    )


def main(
    argv: Sequence[str] | None = None,
    *,
    environ: Mapping[str, str] | None = None,
    client: MirrorClient | None = None,
    connector: Callable[..., Any] = connect_imap,
    sleeper: Callable[[float], None] = time.sleep,
) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)
    secrets: list[str] = []

    try:
        validate_base_url(args.base_url)
        if args.allow_insecure_localhost and (args.imap_host or "").strip().lower() not in LOOPBACK_HOSTS:
            raise MirrorError("--allow-insecure-localhost is only permitted for loopback IMAP hosts")

        mailboxes_lookup, mb_secrets = load_mailboxes(args.mailboxes_path, environ=environ)
        secrets.extend(mb_secrets)

        active_client = client
        if active_client is None:
            token = load_admin_token(args.token_file, environ=environ)
            secrets.append(token)
            active_client = MirrorClient(args.base_url, token)

        while True:
            summary = mirror_once(
                active_client,
                mailboxes_lookup,
                imap_host=args.imap_host,
                imap_port=args.imap_port,
                use_ssl=bool(args.imap_ssl),
                starttls=bool(args.starttls),
                ca_file=args.ca_file,
                allow_insecure_localhost=bool(args.allow_insecure_localhost),
                mailbox=args.mailbox,
                channel=args.channel,
                limit=args.limit,
                dry_run=bool(args.dry_run),
                secrets=secrets,
                connector=connector,
            )
            if args.json:
                print(redact_secrets(json.dumps(summary, indent=2, default=str), secrets))
            else:
                print(redact_secrets(_format_summary_line(summary), secrets))
            if args.once or args.dry_run:
                return 0 if summary.get("ok") else 1
            sleeper(max(1, int(args.interval_sec)))
    except OrchestratorError as exc:
        print(f"error: {redact_secrets(str(exc), secrets)}", file=sys.stderr)
        return 2
    except urllib.error.HTTPError as exc:
        print(f"error: admin API HTTP {exc.code}", file=sys.stderr)
        _close_http_error(exc)
        return 1
    except urllib.error.URLError as exc:
        print(f"error: cannot reach admin API: {redact_secrets(str(exc.reason), secrets)}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
