#!/usr/bin/env python3
"""Send RFC 5322 compliant @aitown.tv email via local Stalwart -> herz-vps DKIM relay with 4-week IP warmup cap.

Supports both CLI flags (--channel --to --subject --body) and JSON on stdin
({channelNumber, toAddress, subject, body}) for stalwart_outbox_daemon.py.
"""
import argparse, datetime, email.utils, json, os, smtplib, ssl, sys, uuid
from email.message import EmailMessage

MAILBOXES_PATH = "/home/mikee/mail-server/mailboxes.json"
WARMUP_STATE_PATH = "/home/mikee/mail-server/warmup-state.json"


def daily_cap(day_num: int) -> int:
    schedule = [50, 70, 95, 120, 150, 200, 270]
    if day_num <= len(schedule):
        return schedule[day_num - 1]
    if day_num <= 14:
        return 1000
    if day_num <= 21:
        return 3500
    return 8000


def check_and_increment_warmup(is_external: bool) -> tuple[int, int]:
    today = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    state = {"start_date": today, "counts": {}}
    if os.path.exists(WARMUP_STATE_PATH):
        try:
            state = json.load(open(WARMUP_STATE_PATH))
        except Exception:
            pass
    start = datetime.date.fromisoformat(state.get("start_date", today))
    day_num = max(1, (datetime.date.fromisoformat(today) - start).days + 1)
    cap = daily_cap(day_num)
    sent = int(state.get("counts", {}).get(today, 0))
    if is_external and sent >= cap:
        raise RuntimeError(f"Fresh-IP warmup cap reached for {today}: {sent}/{cap} (day {day_num})")
    if is_external:
        state.setdefault("counts", {})[today] = sent + 1
        with open(WARMUP_STATE_PATH, "w") as f:
            json.dump(state, f, indent=2)
        os.chmod(WARMUP_STATE_PATH, 0o600)
    return sent + (1 if is_external else 0), cap


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--channel", type=int, default=None)
    ap.add_argument("--to", default=None)
    ap.add_argument("--subject", default=None)
    ap.add_argument("--body", default=None)
    args = ap.parse_args()

    if args.channel is None and not sys.stdin.isatty():
        payload = json.load(sys.stdin)
        channel = int(payload["channelNumber"])
        to_addr = str(payload["toAddress"])
        subject = str(payload["subject"])
        body = str(payload["body"])
    else:
        if args.channel is None or not args.to or not args.subject or args.body is None:
            ap.error("Provide --channel/--to/--subject/--body or JSON on stdin")
        channel, to_addr, subject, body = args.channel, args.to, args.subject, args.body

    raw = json.load(open(MAILBOXES_PATH))
    items = raw.get("mailboxes", list(raw.values())) if isinstance(raw, dict) else raw
    rec = next(
        r
        for r in items
        if isinstance(r, dict) and (r.get("channel") == channel or r.get("username") == f"ch{channel:04d}")
    )
    addr = rec["primaryEmail"]
    is_external = not to_addr.lower().strip().endswith("@aitown.tv")
    sent_count, cap = check_and_increment_warmup(is_external)

    msg = EmailMessage()
    msg["From"] = f"{rec.get('name', addr)} <{addr}>"
    msg["To"] = to_addr
    msg["Subject"] = subject
    msg["Date"] = email.utils.formatdate(localtime=False)
    msg["Message-ID"] = f"<{uuid.uuid4()}@aitown.tv>"
    msg.set_content(body)

    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    with smtplib.SMTP("127.0.0.1", 587, timeout=15) as s:
        s.starttls(context=ctx)
        s.login(rec["username"], rec["password"])
        s.send_message(msg)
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
