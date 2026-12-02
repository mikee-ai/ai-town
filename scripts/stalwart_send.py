#!/usr/bin/env python3
"""Send RFC 5322 compliant @aitown.tv email via Stalwart -> herz-vps DKIM relay with 4-week IP warmup cap.

Supports both CLI flags (--channel --to --subject --body) and JSON on stdin
({channelNumber, toAddress, subject, body, inReplyTo?, references?}) for stalwart_outbox_daemon.py.
"""
import argparse
import datetime
import email.utils
import json
import os
import smtplib
import ssl
import sys
import uuid
from email.message import EmailMessage

MAILBOXES_PATH = "/home/mikee/mail-server/mailboxes.json"
WARMUP_STATE_PATH = "/home/mikee/mail-server/warmup-state.json"
_DEFAULT_MAILBOXES_PATH = MAILBOXES_PATH
_DEFAULT_WARMUP_STATE_PATH = WARMUP_STATE_PATH
LOOPBACK_HOSTS = ("127.0.0.1", "::1", "localhost")


def _resolve_mailboxes_path() -> str:
    if MAILBOXES_PATH != _DEFAULT_MAILBOXES_PATH:
        return MAILBOXES_PATH
    return (os.environ.get("AITOWN_MAILBOXES_PATH") or "").strip() or MAILBOXES_PATH


def _resolve_warmup_state_path() -> str:
    if WARMUP_STATE_PATH != _DEFAULT_WARMUP_STATE_PATH:
        return WARMUP_STATE_PATH
    return (os.environ.get("AITOWN_WARMUP_STATE_PATH") or "").strip() or WARMUP_STATE_PATH


def daily_cap(day_num: int) -> int:
    schedule = [50, 70, 95, 120, 150, 200, 270]
    if day_num <= len(schedule):
        return schedule[day_num - 1]
    if day_num <= 14:
        return 1000
    if day_num <= 21:
        return 3500
    return 8000


def _load_warmup_state(state_path: str, today: str) -> tuple[dict, int, int, int]:
    state: dict = {"start_date": today, "counts": {}}
    if os.path.exists(state_path):
        try:
            with open(state_path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                state = loaded
        except Exception:
            pass
    start = datetime.date.fromisoformat(state.get("start_date", today))
    day_num = max(1, (datetime.date.fromisoformat(today) - start).days + 1)
    cap = daily_cap(day_num)
    sent = int(state.get("counts", {}).get(today, 0))
    return state, day_num, sent, cap


def check_warmup_cap(is_external: bool) -> tuple[int, int]:
    today = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    state_path = _resolve_warmup_state_path()
    _, day_num, sent, cap = _load_warmup_state(state_path, today)
    if is_external and sent >= cap:
        raise RuntimeError(f"Fresh-IP warmup cap reached for {today}: {sent}/{cap} (day {day_num})")
    return sent, cap


def record_warmup_send(is_external: bool) -> tuple[int, int]:
    today = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    state_path = _resolve_warmup_state_path()
    state, _, sent, cap = _load_warmup_state(state_path, today)
    if is_external:
        counts = state.setdefault("counts", {})
        counts[today] = sent + 1
        parent = os.path.dirname(state_path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(state_path, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2)
        os.chmod(state_path, 0o600)
        return sent + 1, cap
    return sent, cap


def check_and_increment_warmup(is_external: bool) -> tuple[int, int]:
    check_warmup_cap(is_external)
    return record_warmup_send(is_external)


def _parse_single_recipient(to_addr: str) -> str:
    """Parse and validate a single RFC 5322 recipient address; raise ValueError if unsafe."""
    if not isinstance(to_addr, str):
        raise ValueError("recipient address must be a string")
    raw = to_addr.strip()
    if not raw:
        raise ValueError("recipient address is required")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ValueError("recipient address must not contain control characters")
    if "," in raw or ";" in raw:
        raise ValueError("recipient address must be a single address")
    addrs = email.utils.getaddresses([raw])
    if len(addrs) != 1:
        raise ValueError("recipient address must resolve to a single address")
    parsed = (addrs[0][1] or "").strip().lower()
    if email.utils.parseaddr(raw)[1].strip().lower() != parsed:
        raise ValueError("recipient address failed single-address validation")
    if not parsed or any(ch.isspace() for ch in parsed) or parsed.count("@") != 1:
        raise ValueError("recipient address is malformed")
    local, _, domain = parsed.partition("@")
    if not local or not domain:
        raise ValueError("recipient address must have non-empty local and domain parts")
    return parsed


def validate_recipient_address(to_addr: str) -> str:
    """Validate single recipient address before setting message headers; returns stripped input."""
    _parse_single_recipient(to_addr)
    return to_addr.strip()


def is_external_recipient(to_addr: str) -> bool:
    try:
        parsed = _parse_single_recipient(to_addr)
    except ValueError:
        return True
    local, _, domain = parsed.partition("@")
    return not (bool(local) and domain == "aitown.tv")


def build_smtp_ssl_context(
    ca_file: str | None = None,
    allow_insecure_localhost: bool = False,
    smtp_host: str = "127.0.0.1",
) -> ssl.SSLContext:
    host_norm = (smtp_host or "").strip().lower()
    if allow_insecure_localhost:
        if host_norm not in LOOPBACK_HOSTS:
            raise ValueError(
                "--allow-insecure-localhost is only permitted for loopback SMTP hosts"
            )
        return ssl._create_unverified_context()
    resolved_ca = (
        (ca_file or "").strip()
        or (os.environ.get("AITOWN_SMTP_CA_FILE") or "").strip()
        or (os.environ.get("SSL_CERT_FILE") or "").strip()
        or None
    )
    return ssl.create_default_context(cafile=resolved_ca)


def _clean_header_value(raw: object) -> str:
    val = str(raw or "").strip()
    if "\n" in val or "\r" in val:
        raise ValueError("email header value must not contain newlines")
    return val


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--channel", type=int, default=None)
    ap.add_argument("--to", default=None)
    ap.add_argument("--subject", default=None)
    ap.add_argument("--body", default=None)
    ap.add_argument("--in-reply-to", default=None)
    ap.add_argument("--references", default=None)
    ap.add_argument("--smtp-host", default=None)
    ap.add_argument("--smtp-port", type=int, default=None)
    ap.add_argument("--ca-file", default=None)
    ap.add_argument("--tls-server-name", default=None)
    ap.add_argument(
        "--allow-insecure-localhost",
        action="store_true",
        help="allow unverified TLS certificate only when SMTP host is loopback",
    )
    args = ap.parse_args()

    in_reply_to = _clean_header_value(args.in_reply_to)
    references = _clean_header_value(args.references)

    if args.channel is None and not sys.stdin.isatty():
        payload = json.load(sys.stdin)
        channel = int(payload["channelNumber"])
        to_addr = str(payload["toAddress"])
        subject = str(payload["subject"])
        body = str(payload["body"])
        if not in_reply_to:
            in_reply_to = _clean_header_value(payload.get("inReplyTo"))
        if not references:
            references = _clean_header_value(payload.get("references"))
    else:
        if args.channel is None or not args.to or not args.subject or args.body is None:
            ap.error("Provide --channel/--to/--subject/--body or JSON on stdin")
        channel, to_addr, subject, body = args.channel, args.to, args.subject, args.body

    to_addr = validate_recipient_address(to_addr)
    subject = _clean_header_value(subject)

    mailboxes_path = _resolve_mailboxes_path()
    with open(mailboxes_path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    items = raw.get("mailboxes", list(raw.values())) if isinstance(raw, dict) else raw
    rec = next(
        r
        for r in items
        if isinstance(r, dict) and (r.get("channel") == channel or r.get("username") == f"ch{channel:04d}")
    )
    addr = rec["primaryEmail"]
    is_external = is_external_recipient(to_addr)
    check_warmup_cap(is_external)

    msg = EmailMessage()
    msg["From"] = f"{rec.get('name', addr)} <{addr}>"
    msg["To"] = to_addr
    msg["Subject"] = subject
    msg["Date"] = email.utils.formatdate(localtime=False)
    msg["Message-ID"] = f"<{uuid.uuid4()}@aitown.tv>"
    if in_reply_to:
        msg["In-Reply-To"] = in_reply_to
    if references:
        msg["References"] = references
    msg.set_content(body)

    smtp_host = (
        (args.smtp_host or "").strip()
        or (os.environ.get("AITOWN_SMTP_HOST") or "").strip()
        or "127.0.0.1"
    )
    smtp_port = (
        args.smtp_port
        if args.smtp_port is not None
        else int((os.environ.get("AITOWN_SMTP_PORT") or "").strip() or "587")
    )
    tls_server_name = (
        (args.tls_server_name or "").strip()
        or (os.environ.get("AITOWN_SMTP_TLS_SERVER_NAME") or "").strip()
        or None
    )

    ctx = build_smtp_ssl_context(
        ca_file=args.ca_file,
        allow_insecure_localhost=args.allow_insecure_localhost,
        smtp_host=smtp_host,
    )
    with smtplib.SMTP(smtp_host, smtp_port, timeout=15) as s:
        if tls_server_name:
            s._host = tls_server_name
        s.starttls(context=ctx)
        s.login(rec["username"], rec["password"])
        s.send_message(msg)

    sent_count, cap = record_warmup_send(is_external)
    print(
        json.dumps(
            {
                "ok": True,
                "smtpCode": 250,
                "smtpResponse": "250 2.0.0 OK queued in Stalwart",
                "from": addr,
                "to": to_addr,
                "messageId": msg["Message-ID"],
                "warmupSentToday": sent_count,
                "warmupCap": cap,
            }
        )
    )


if __name__ == "__main__":
    main()
