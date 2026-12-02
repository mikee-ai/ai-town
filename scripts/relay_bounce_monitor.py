#!/usr/bin/env python3
"""herz-vps Postfix relay bounce monitor (US-007).

Reads Postfix `smtp` delivery lines and reports the reputation numbers that
matter for `@aitown.tv`:

  sent         `status=sent` (2xx accepted, e.g. `250 2.0.0 OK`)
  hard_bounces `status=bounced` with a 5xx reply (e.g. `550 5.1.1`)
  soft_bounces `status=bounced` with a 4xx reply
  deferred_421 `status=deferred` with a 421 rate-limit/throttle reply

`bounce_rate = hard_bounces / (sent + hard_bounces)` — soft bounces and
deferrals are still in flight, so they are reported but not counted as losses.

Alerting: `dealradar-ntfy` is notified when the hard bounce rate exceeds 3% or
when Gmail answers with 421 throttling. `--dry-run` prints the alert instead of
posting it.

Usage:
  ssh herz-vps 'journalctl -u postfix@- --since -1h --no-pager' \
    | python3 scripts/relay_bounce_monitor.py --json
  python3 scripts/relay_bounce_monitor.py --log /var/log/mail.log --dry-run
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.request
from typing import Any, Iterable, Mapping, Sequence

DEFAULT_BOUNCE_THRESHOLD = 0.03
DEFAULT_MIN_SAMPLE = 10
DEFAULT_NTFY_URL = "http://127.0.0.1:8486"
DEFAULT_NTFY_TOPIC = "aitown-alerts"
NTFY_TIMEOUT_SEC = 10.0
GMAIL_DOMAINS = ("gmail.com", "googlemail.com")

STATUS_RE = re.compile(r"\bstatus=([a-z]+)")
# Only real SMTP replies count: `said: 550 ...`, `(250 2.0.0 OK)`, or `421 4.7.0`.
# A bare `\b\d{3}\b` would match octets of relay IPs such as 142.250.1.2.
REPLY_CODE_RES = (
    re.compile(r"\bsaid:\s*([245]\d{2})\b"),
    re.compile(r"\(([245]\d{2})\s+(?:\d\.\d\.\d|[A-Za-z])"),
    re.compile(r"\b([245]\d{2})\s+\d\.\d\.\d\b"),
)
RECIPIENT_RE = re.compile(r"\bto=<([^>]+)>")
RELAY_RE = re.compile(r"\brelay=([^\s,]+)")


def _extract_smtp_code(line: str) -> int | None:
    for pattern in REPLY_CODE_RES:
        match = pattern.search(line)
        if match:
            return int(match.group(1))
    return None


def _recipient_domain(line: str) -> str | None:
    match = RECIPIENT_RE.search(line)
    if not match:
        return None
    address = match.group(1).strip().lower()
    if "@" not in address:
        return None
    return address.rsplit("@", 1)[1] or None


def _is_gmail(line: str, domain: str | None) -> bool:
    if domain and domain in GMAIL_DOMAINS:
        return True
    relay = RELAY_RE.search(line)
    return bool(relay and "google" in relay.group(1).lower())


def parse_postfix_log_lines(
    lines: Iterable[str], *, min_sample: int = DEFAULT_MIN_SAMPLE
) -> dict[str, Any]:
    """Fold Postfix smtp log lines into sent / bounce / throttle counters."""
    sent = 0
    hard_bounces = 0
    soft_bounces = 0
    deferred_421 = 0
    other_deferred = 0
    lines_seen = 0
    throttled_domains: dict[str, int] = {}
    gmail_421 = 0

    for raw in lines or ():
        line = str(raw or "")
        if not line.strip():
            continue
        lines_seen += 1
        status_match = STATUS_RE.search(line)
        if not status_match:
            continue
        status = status_match.group(1)
        reply = _extract_smtp_code(line)

        if status == "sent":
            sent += 1
        elif status == "bounced":
            if reply is not None and 500 <= reply <= 599:
                hard_bounces += 1
            elif reply is not None and 400 <= reply <= 499:
                soft_bounces += 1
            else:
                hard_bounces += 1
        elif status == "deferred":
            if reply == 421:
                deferred_421 += 1
                domain = _recipient_domain(line) or "unknown"
                throttled_domains[domain] = throttled_domains.get(domain, 0) + 1
                if _is_gmail(line, _recipient_domain(line)):
                    gmail_421 += 1
            else:
                other_deferred += 1

    attempts = sent + hard_bounces
    bounce_rate = (hard_bounces / attempts) if attempts else 0.0
    effective_min = max(0, int(min_sample))
    return {
        "lines_seen": lines_seen,
        "sent": sent,
        "hard_bounces": hard_bounces,
        "soft_bounces": soft_bounces,
        "deferred_421": deferred_421,
        "other_deferred": other_deferred,
        "total_attempts": attempts,
        "bounce_rate": bounce_rate,
        "min_sample": effective_min,
        "sampled": attempts >= effective_min,
        "throttled_domains": throttled_domains,
        "gmail_421": gmail_421,
    }


def alert_reasons(
    summary: Mapping[str, Any],
    *,
    threshold: float = DEFAULT_BOUNCE_THRESHOLD,
    min_sample: int = DEFAULT_MIN_SAMPLE,
) -> list[str]:
    """Which alert conditions the summary breaches (empty list = healthy)."""
    reasons: list[str] = []
    attempts = int(summary.get("total_attempts") or 0)
    effective_min = max(0, int(min_sample))
    if attempts >= effective_min and float(summary.get("bounce_rate") or 0.0) > threshold:
        reasons.append(
            f"hard bounce rate {float(summary['bounce_rate']) * 100:.2f}% exceeds "
            f"{threshold * 100:.0f}% ({summary.get('hard_bounces', 0)}/"
            f"{attempts})"
        )
    if int(summary.get("gmail_421") or 0) > 0:
        reasons.append(f"Gmail 421 throttling observed {summary['gmail_421']}x")
    return reasons


def build_ntfy_request(
    summary: Mapping[str, Any],
    *,
    topic: str = DEFAULT_NTFY_TOPIC,
    url: str = DEFAULT_NTFY_URL,
    threshold: float = DEFAULT_BOUNCE_THRESHOLD,
    min_sample: int = DEFAULT_MIN_SAMPLE,
) -> urllib.request.Request | None:
    """POST request for the alert, or None when nothing is breached."""
    reasons = alert_reasons(summary, threshold=threshold, min_sample=min_sample)
    if not reasons:
        return None
    message = " | ".join(reasons)
    body = (
        f"{message}\n"
        f"sent={summary.get('sent', 0)} hard={summary.get('hard_bounces', 0)} "
        f"soft={summary.get('soft_bounces', 0)} deferred421={summary.get('deferred_421', 0)}"
    ).encode("utf-8")
    attempts = int(summary.get("total_attempts") or 0)
    high_bounce = attempts >= max(0, int(min_sample)) and float(summary.get("bounce_rate") or 0.0) > threshold
    return urllib.request.Request(
        f"{str(url).rstrip('/')}/{topic}",
        data=body,
        method="POST",
        headers={
            "Title": "aitown.tv relay bounce alert",
            "Priority": "high" if high_bounce else "default",
            "Tags": "warning,email",
            "Content-Type": "text/plain; charset=utf-8",
        },
    )


def emit_ntfy(
    summary: Mapping[str, Any],
    *,
    topic: str = DEFAULT_NTFY_TOPIC,
    url: str = DEFAULT_NTFY_URL,
    threshold: float = DEFAULT_BOUNCE_THRESHOLD,
    min_sample: int = DEFAULT_MIN_SAMPLE,
    opener: Any = None,
) -> dict[str, Any]:
    """Post the alert (if any). Returns `{sent, status, reasons}`."""
    reasons = alert_reasons(summary, threshold=threshold, min_sample=min_sample)
    request = build_ntfy_request(
        summary, topic=topic, url=url, threshold=threshold, min_sample=min_sample
    )
    if request is None:
        return {"sent": False, "status": None, "reasons": reasons}
    open_request = opener or urllib.request.urlopen
    try:
        with open_request(request, timeout=NTFY_TIMEOUT_SEC) as response:
            return {
                "sent": True,
                "status": int(getattr(response, "status", 200)),
                "reasons": reasons,
            }
    except Exception as exc:  # network failures must never crash the monitor
        return {"sent": False, "status": None, "reasons": reasons, "error": str(exc)}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Postfix relay bounce/421 monitor for herz-vps",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--log", default="-", help="log file path, or - for stdin")
    parser.add_argument("--threshold", type=float, default=DEFAULT_BOUNCE_THRESHOLD)
    parser.add_argument(
        "--min-sample",
        type=int,
        default=DEFAULT_MIN_SAMPLE,
        help="minimum total attempts before bounce-rate alerts fire",
    )
    parser.add_argument("--ntfy-url", default=DEFAULT_NTFY_URL)
    parser.add_argument("--topic", default=DEFAULT_NTFY_TOPIC)
    parser.add_argument("--json", action="store_true", help="print the summary as JSON")
    parser.add_argument("--dry-run", action="store_true", help="print the alert, do not post")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(list(argv) if argv is not None else None)

    if args.log == "-":
        lines = sys.stdin
    else:
        with open(args.log, "r", encoding="utf-8", errors="replace") as handle:
            lines = handle.readlines()

    summary = parse_postfix_log_lines(lines, min_sample=args.min_sample)
    reasons = alert_reasons(summary, threshold=args.threshold, min_sample=args.min_sample)
    summary["alert_reasons"] = reasons

    if args.json:
        print(json.dumps(summary, indent=2))
    else:
        print(
            f"sent={summary['sent']} hard={summary['hard_bounces']} "
            f"soft={summary['soft_bounces']} deferred421={summary['deferred_421']} "
            f"bounce_rate={summary['bounce_rate'] * 100:.2f}%"
        )
        for reason in reasons:
            print(f"ALERT: {reason}")

    if args.dry_run:
        if reasons:
            print(
                f"dry-run: would POST to {args.ntfy_url.rstrip('/')}/{args.topic}",
                file=sys.stderr,
            )
        return 0
    if reasons:
        result = emit_ntfy(
            summary,
            topic=args.topic,
            url=args.ntfy_url,
            threshold=args.threshold,
            min_sample=args.min_sample,
        )
        if result.get("error"):
            print(f"warning: ntfy alert failed: {result['error']}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
