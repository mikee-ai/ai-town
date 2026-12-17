#!/usr/bin/env python3
"""Stalwart @aitown.tv outbox daemon (US-007).

Bridges the Convex `stalwartOutbox` queue to the existing `stalwart_send.py`
sender:

  claim  -> POST /admin-api/comms/stalwart/claim   { workerId, channelNumber? }
  send   -> invoke `stalwart_send.py` with the job JSON on stdin
  ack    -> POST /admin-api/comms/stalwart/ack     { mailId, status, ... }

`stalwart_send.py` contract (one mail per process, JSON in, JSON on stdout):

  stdin : {"mailId", "channelNumber", "fromAddress", "toAddress", "subject", "body"}
  stdout: {"ok": true, "smtpCode": 250, "smtpResponse": "250 2.0.0 OK"}

Exit code 0 means the message was handed to Stalwart. When stdout carries no
JSON object the daemon falls back to scraping the SMTP reply out of stdout/stderr
and the process exit code, so a plain SMTP-speaking sender still works:

  2xx -> sent | 5xx -> bounced/hard | 4xx (421, 450, 451) -> bounced/soft
  no reply / non-zero exit -> failed

The Convex bounce brake is authoritative: when it is engaged, claim returns
`{ tripped: true, job: null }` and the daemon idles without touching the queue.

Usage:
  python3 scripts/stalwart_outbox_daemon.py --once [--dry-run]
  python3 scripts/stalwart_outbox_daemon.py --interval-sec 30

Security invariants (shared with `computer_orchestrator`):
  - The admin token never comes from argv (`AITOWN_ADMIN_TOKEN`, `ADMIN_TOKEN`,
    or `~/.aitown-admin-token` at 0600 only) and travels in `X-Admin-Token`.
  - Non-loopback plain `http://` base URLs are refused.
  - Token values and URL credentials are redacted from all output.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Mapping, Sequence

from computer_orchestrator import (
    OrchestratorError,
    load_admin_token,
    redact_secrets,
    validate_base_url,
)

DEFAULT_BASE_URL = "https://aitown.tv"
DEFAULT_SEND_SCRIPT = str(Path(__file__).resolve().parent / "stalwart_send.py")
DEFAULT_TIMEOUT_SEC = 120
MAX_SMTP_RESPONSE_CHARS = 500
MAX_ERROR_CHARS = 1000
DEFAULT_INTERVAL_SEC = 30

ACK_STATUSES = ("sent", "bounced", "complained", "failed")
BOUNCE_TYPES = ("hard", "soft")

CLAIM_PATH = "/admin-api/comms/stalwart/claim"
ACK_PATH = "/admin-api/comms/stalwart/ack"

SMTP_CODE_RE = re.compile(r"\b([245]\d{2})\b")


class OutboxError(OrchestratorError):
    """Raised when a job cannot be shaped into a valid claim/ack payload."""


# ---------------------------------------------------------------- payloads


def outbox_claim_payload(
    *, worker_id: str, channel_number: int | None = None
) -> dict[str, Any]:
    """Claim body for `/admin-api/comms/stalwart/claim`."""
    worker = str(worker_id or "").strip()
    if not worker:
        raise OutboxError("workerId is required to claim Stalwart mail")
    payload: dict[str, Any] = {"workerId": worker}
    if channel_number is not None:
        payload["channelNumber"] = int(channel_number)
    return payload


def outbox_ack_payload(
    *,
    mail_id: str,
    status: str,
    channel_number: int | None = None,
    bounce_type: str | None = None,
    smtp_code: int | None = None,
    smtp_response: str | None = None,
    error: str | None = None,
    worker_id: str | None = None,
) -> dict[str, Any]:
    """Ack body for `/admin-api/comms/stalwart/ack`, validated before sending."""
    mail = str(mail_id or "").strip()
    if not mail:
        raise OutboxError("mailId is required to ack Stalwart mail")

    normalized = str(status or "").strip().lower()
    if normalized not in ACK_STATUSES:
        raise OutboxError(f"status must be one of {', '.join(ACK_STATUSES)}")

    payload: dict[str, Any] = {"mailId": mail, "status": normalized}
    if channel_number is not None:
        payload["channelNumber"] = int(channel_number)

    if normalized == "bounced":
        bounce = str(bounce_type or "").strip().lower()
        if bounce not in BOUNCE_TYPES:
            raise OutboxError("bounceType (hard|soft) is required when bounced")
        payload["bounceType"] = bounce

    if smtp_code is not None:
        payload["smtpCode"] = int(smtp_code)
    if smtp_response:
        payload["smtpResponse"] = str(smtp_response)[:MAX_SMTP_RESPONSE_CHARS]
    if error:
        payload["error"] = str(error)[:MAX_ERROR_CHARS]
    if worker_id:
        payload["workerId"] = str(worker_id)
    return payload


def dry_run_report(
    *, worker_id: str, channel_number: int | None = None
) -> dict[str, Any]:
    """What the daemon would send, without claiming anything or loading a token."""
    return {
        "dry_run": True,
        "claim": outbox_claim_payload(worker_id=worker_id, channel_number=channel_number),
        "ack": {
            "sent": outbox_ack_payload(
                mail_id="<mailId>", status="sent", channel_number=channel_number
            ),
            "bounced": outbox_ack_payload(
                mail_id="<mailId>",
                status="bounced",
                channel_number=channel_number,
                bounce_type="hard",
                smtp_code=550,
                smtp_response="550 5.1.1 recipient rejected",
            ),
        },
    }


# ---------------------------------------------------------------- sender


def send_job_payload(job: Mapping[str, Any]) -> dict[str, Any]:
    """The exact JSON handed to `stalwart_send.py` on stdin."""
    mail_id = str(job.get("mailId") or "").strip()
    if not mail_id:
        raise OutboxError("job is missing mailId")
    for key in ("fromAddress", "toAddress", "subject", "body"):
        if not str(job.get(key) or "").strip():
            raise OutboxError(f"job is missing {key}")
    payload: dict[str, Any] = {
        "mailId": mail_id,
        "channelNumber": job.get("channelNumber"),
        "fromAddress": str(job["fromAddress"]),
        "toAddress": str(job["toAddress"]),
        "subject": str(job["subject"]),
        "body": str(job["body"]),
    }
    in_reply_to = str(job.get("inReplyTo") or "").strip()
    if in_reply_to:
        payload["inReplyTo"] = in_reply_to
    references = str(job.get("references") or "").strip()
    if references:
        payload["references"] = references
    return payload


def build_send_command(
    send_script: str = DEFAULT_SEND_SCRIPT,
    python_executable: str | None = None,
) -> list[str]:
    return [python_executable or sys.executable, str(send_script)]


def bounce_type_for_code(smtp_code: int | None) -> str | None:
    """5xx = permanent (hard), 4xx = transient (soft)."""
    if smtp_code is None:
        return None
    if 500 <= int(smtp_code) <= 599:
        return "hard"
    if 400 <= int(smtp_code) <= 499:
        return "soft"
    return None


def parse_send_output(exit_code: int, stdout: str, stderr: str) -> dict[str, Any]:
    """Normalize a sender run into `{ok, smtp_code, smtp_response, error}`."""
    smtp_code: int | None = None
    smtp_response: str | None = None
    reported_ok: bool | None = None

    for line in reversed((stdout or "").splitlines()):
        candidate = line.strip()
        if not candidate.startswith("{"):
            continue
        try:
            parsed = json.loads(candidate)
        except json.JSONDecodeError:
            continue
        if not isinstance(parsed, dict):
            continue
        if "ok" in parsed:
            reported_ok = bool(parsed.get("ok"))
        raw_code = parsed.get("smtpCode", parsed.get("smtp_code"))
        if raw_code is not None:
            try:
                smtp_code = int(raw_code)
            except (TypeError, ValueError):
                smtp_code = None
        raw_response = parsed.get("smtpResponse", parsed.get("smtp_response"))
        if raw_response:
            smtp_response = str(raw_response)[:MAX_SMTP_RESPONSE_CHARS]
        break

    combined = f"{stdout or ''}\n{stderr or ''}"
    if smtp_code is None:
        for match in SMTP_CODE_RE.finditer(combined):
            code = int(match.group(1))
            if 200 <= code <= 599:
                smtp_code = code
                break
    if smtp_response is None and smtp_code is not None:
        for line in combined.splitlines():
            if str(smtp_code) in line:
                smtp_response = line.strip()[:MAX_SMTP_RESPONSE_CHARS]
                break

    ok = reported_ok if reported_ok is not None else int(exit_code) == 0
    if smtp_code is not None and smtp_code >= 400:
        ok = False
    return {
        "ok": bool(ok),
        "smtp_code": smtp_code,
        "smtp_response": smtp_response,
        "error": None if ok else (stderr or stdout or "").strip()[-MAX_ERROR_CHARS:] or None,
    }


def classify_send_result(result: Mapping[str, Any]) -> tuple[str, str | None]:
    """Map a normalized sender result to `(ack status, bounceType)`."""
    code = result.get("smtp_code")
    bounce = bounce_type_for_code(int(code) if code is not None else None)
    if bounce == "hard":
        return "bounced", "hard"
    if bounce == "soft":
        return "bounced", "soft"
    if result.get("ok"):
        return "sent", None
    return "failed", None


def send_job(
    job: Mapping[str, Any],
    *,
    send_script: str = DEFAULT_SEND_SCRIPT,
    python_executable: str | None = None,
    timeout_sec: int = DEFAULT_TIMEOUT_SEC,
    runner: Any = None,
    secrets: Sequence[str] = (),
) -> dict[str, Any]:
    """Run the sender once for one job and normalize its result."""
    if not Path(send_script).exists():
        return {
            "ok": False,
            "smtp_code": None,
            "smtp_response": None,
            "error": f"send script not found: {send_script}",
            "exit_code": 127,
        }

    command = build_send_command(send_script, python_executable)
    payload = json.dumps(send_job_payload(job))
    run = runner or subprocess.run
    try:
        proc = run(
            command,
            input=payload,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
        )
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "smtp_code": None,
            "smtp_response": None,
            "error": f"stalwart_send.py timed out after {timeout_sec}s",
            "exit_code": 124,
        }
    except OSError as exc:
        return {
            "ok": False,
            "smtp_code": None,
            "smtp_response": None,
            "error": redact_secrets(f"failed to start sender: {exc}", secrets),
            "exit_code": 126,
        }

    parsed = parse_send_output(
        int(getattr(proc, "returncode", 1)),
        str(getattr(proc, "stdout", "") or ""),
        str(getattr(proc, "stderr", "") or ""),
    )
    parsed["exit_code"] = int(getattr(proc, "returncode", 1))
    if parsed.get("error"):
        parsed["error"] = redact_secrets(str(parsed["error"]), secrets)
    return parsed


# ---------------------------------------------------------------- convex


class StalwartClient:
    """Minimal `/admin-api/comms/stalwart/*` client (token in a header only)."""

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

    def _post(self, path: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "X-Admin-Token": self._token,
            },
        )
        with self._opener(request, timeout=self.timeout) as response:
            body = response.read().decode("utf-8")
        return json.loads(body) if body.strip() else {}

    def claim(
        self, *, worker_id: str, channel_number: int | None = None
    ) -> dict[str, Any]:
        return self._post(
            CLAIM_PATH,
            outbox_claim_payload(worker_id=worker_id, channel_number=channel_number),
        )

    def ack(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        return self._post(ACK_PATH, payload)


def claim_and_send_once(
    client: StalwartClient,
    *,
    worker_id: str,
    channel_number: int | None = None,
    send_script: str = DEFAULT_SEND_SCRIPT,
    timeout_sec: int = DEFAULT_TIMEOUT_SEC,
    runner: Any = None,
    secrets: Sequence[str] = (),
) -> dict[str, Any]:
    """Claim one mail, send it, ack the outcome. Never leaves a job un-acked."""
    claim = client.claim(worker_id=worker_id, channel_number=channel_number)
    if not isinstance(claim, dict):
        return {"claimed": False, "reason": "unexpected claim response"}
    if claim.get("tripped"):
        return {
            "claimed": False,
            "tripped": True,
            "reason": claim.get("reason"),
            "brake": claim.get("brake"),
        }

    job = claim.get("job")
    if not isinstance(job, dict) or not job:
        return {"claimed": False, "reason": claim.get("reason")}

    sent = send_job(
        job,
        send_script=send_script,
        timeout_sec=timeout_sec,
        runner=runner,
        secrets=secrets,
    )
    status, bounce_type = classify_send_result(sent)
    ack = client.ack(
        outbox_ack_payload(
            mail_id=str(job.get("mailId")),
            status=status,
            channel_number=job.get("channelNumber"),
            bounce_type=bounce_type,
            smtp_code=sent.get("smtp_code"),
            smtp_response=sent.get("smtp_response"),
            error=sent.get("error") if status == "failed" else None,
            worker_id=worker_id,
        )
    )
    return {
        "claimed": True,
        "mailId": job.get("mailId"),
        "status": status,
        "bounceType": bounce_type,
        "smtpCode": sent.get("smtp_code"),
        "exit_code": sent.get("exit_code"),
        "ack": ack,
    }


# ---------------------------------------------------------------- cli


def default_worker_id() -> str:
    try:
        return f"stalwart-outbox-{os.uname().nodename}"
    except AttributeError:  # pragma: no cover - non-POSIX
        return "stalwart-outbox-daemon"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Stalwart @aitown.tv outbox daemon (Convex claim -> send -> ack)",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--once", action="store_true", help="claim one mail, then exit")
    parser.add_argument("--dry-run", action="store_true", help="print payloads, touch nothing")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    parser.add_argument("--token-file", default=None)
    parser.add_argument("--worker-id", default=default_worker_id())
    parser.add_argument("--channel", type=int, default=None, help="only claim this channel")
    parser.add_argument("--send-script", default=DEFAULT_SEND_SCRIPT)
    parser.add_argument("--timeout-sec", type=int, default=DEFAULT_TIMEOUT_SEC)
    parser.add_argument("--interval-sec", type=int, default=DEFAULT_INTERVAL_SEC)
    return parser


def main(
    argv: Sequence[str] | None = None, environ: Mapping[str, str] | None = None
) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)

    try:
        if args.dry_run:
            report = dry_run_report(
                worker_id=args.worker_id, channel_number=args.channel
            )
            report["sendCommand"] = " ".join(build_send_command(args.send_script))
            print(json.dumps(report, indent=2))
            return 0

        token = load_admin_token(args.token_file, environ=environ)
        client = StalwartClient(args.base_url, token)
        while True:
            outcome = claim_and_send_once(
                client,
                worker_id=args.worker_id,
                channel_number=args.channel,
                send_script=args.send_script,
                timeout_sec=args.timeout_sec,
                secrets=(token,),
            )
            print(redact_secrets(json.dumps(outcome, indent=2, default=str), (token,)))
            if args.once:
                return 0 if outcome.get("acked", True) and not outcome.get("error") else 1
            if not outcome.get("claimed"):
                time.sleep(max(1, args.interval_sec))
    except OutboxError as exc:
        print(f"error: {redact_secrets(str(exc), ())}", file=sys.stderr)
        return 2
    except urllib.error.HTTPError as exc:
        print(f"error: Convex HTTP {exc.code}", file=sys.stderr)
        return 1
    except urllib.error.URLError as exc:
        print(f"error: cannot reach Convex: {exc.reason}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
