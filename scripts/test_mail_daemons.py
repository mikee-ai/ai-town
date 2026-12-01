#!/usr/bin/env python3
"""Unit tests for the Stalwart outbox daemon and Postfix relay monitor (US-007).

Run: python3 -m unittest scripts/test_mail_daemons.py
"""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import relay_bounce_monitor as monitor  # noqa: E402
import stalwart_outbox_daemon as daemon  # noqa: E402

SENT_LINE = (
    "Dec  1 10:00:00 herz-vps postfix/smtp[1234]: 4ABCD: to=<a@gmail.com>, "
    "relay=gmail-smtp-in.l.google.com[142.250.1.1]:25, delay=1.2, dsn=2.0.0, "
    "status=sent (250 2.0.0 OK   abc123 - gsmtp)"
)
HARD_BOUNCE_LINE = (
    "Dec  1 10:00:01 herz-vps postfix/smtp[1235]: 5BCDE: to=<x@y.com>, "
    "relay=mx.y.com[10.0.0.1]:25, dsn=5.1.1, status=bounced "
    "(host mx.y.com said: 550 5.1.1 <x@y.com>: Recipient address rejected)"
)
THROTTLE_421_LINE = (
    "Dec  1 10:00:02 herz-vps postfix/smtp[1236]: 6CDEF: to=<b@gmail.com>, "
    "relay=gmail-smtp-in.l.google.com[142.250.1.2]:25, "
    "status=deferred (host gmail-smtp-in.l.google.com said: 421 4.7.0 "
    "Try again later, closing connection)"
)
SOFT_BOUNCE_LINE = (
    "Dec  1 10:00:03 herz-vps postfix/smtp[1237]: 7DEFG: to=<c@y.com>, "
    "relay=mx.y.com[10.0.0.2]:25, status=bounced "
    "(host mx.y.com said: 452 4.2.2 Mailbox full)"
)
OTHER_DEFERRED_LINE = (
    "Dec  1 10:00:04 herz-vps postfix/smtp[1238]: 8EFGH: to=<d@y.com>, "
    "relay=mx.y.com[10.0.0.3]:25, status=deferred (connect timed out)"
)


class FakeProc:
    def __init__(self, returncode: int = 0, stdout: str = "", stderr: str = ""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


def make_runner(returncode: int = 0, stdout: str = "", stderr: str = ""):
    calls: dict = {}

    def runner(command, **kwargs):
        calls["command"] = command
        calls["input"] = kwargs.get("input")
        calls["timeout"] = kwargs.get("timeout")
        return FakeProc(returncode, stdout, stderr)

    runner.calls = calls
    return runner


class FakeResponse:
    def __init__(self, body: str = "{}", status: int = 200):
        self.body = body.encode("utf-8")
        self.status = status

    def read(self) -> bytes:
        return self.body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class PostfixParsingTests(unittest.TestCase):
    def test_250_ok_counts_as_sent(self):
        summary = monitor.parse_postfix_log_lines([SENT_LINE])
        self.assertEqual(summary["sent"], 1)
        self.assertEqual(summary["hard_bounces"], 0)
        self.assertEqual(summary["bounce_rate"], 0.0)

    def test_550_5_1_1_counts_as_hard_bounce(self):
        summary = monitor.parse_postfix_log_lines([HARD_BOUNCE_LINE])
        self.assertEqual(summary["hard_bounces"], 1)
        self.assertEqual(summary["soft_bounces"], 0)
        self.assertEqual(summary["bounce_rate"], 1.0)

    def test_421_deferred_is_throttling_not_a_bounce(self):
        summary = monitor.parse_postfix_log_lines([THROTTLE_421_LINE])
        self.assertEqual(summary["deferred_421"], 1)
        self.assertEqual(summary["hard_bounces"], 0)
        self.assertEqual(summary["gmail_421"], 1)
        self.assertEqual(summary["throttled_domains"], {"gmail.com": 1})

    def test_452_bounce_is_soft(self):
        summary = monitor.parse_postfix_log_lines([SOFT_BOUNCE_LINE])
        self.assertEqual(summary["soft_bounces"], 1)
        self.assertEqual(summary["hard_bounces"], 0)

    def test_deferred_without_421_is_other_deferred(self):
        summary = monitor.parse_postfix_log_lines([OTHER_DEFERRED_LINE])
        self.assertEqual(summary["other_deferred"], 1)
        self.assertEqual(summary["deferred_421"], 0)

    def test_mixed_log_bounce_rate_and_attempts(self):
        summary = monitor.parse_postfix_log_lines(
            [SENT_LINE, SENT_LINE, SENT_LINE, HARD_BOUNCE_LINE, THROTTLE_421_LINE]
        )
        self.assertEqual(summary["sent"], 3)
        self.assertEqual(summary["hard_bounces"], 1)
        self.assertEqual(summary["total_attempts"], 4)
        self.assertAlmostEqual(summary["bounce_rate"], 0.25)

    def test_blank_and_noise_lines_are_ignored(self):
        summary = monitor.parse_postfix_log_lines(
            ["", "   ", "postfix/qmgr[111]: 4ABCD: from=<x@aitown.tv>, size=1234, nrcpt=1 (queue active)"]
        )
        self.assertEqual(summary["sent"], 0)
        self.assertEqual(summary["hard_bounces"], 0)
        self.assertEqual(summary["bounce_rate"], 0.0)

    def test_empty_log_has_zero_rate(self):
        summary = monitor.parse_postfix_log_lines([])
        self.assertEqual(summary["total_attempts"], 0)
        self.assertEqual(summary["bounce_rate"], 0.0)
        self.assertEqual(monitor.alert_reasons(summary), [])


class AlertTests(unittest.TestCase):
    def test_exactly_three_percent_does_not_alert(self):
        summary = monitor.parse_postfix_log_lines([SENT_LINE] * 97 + [HARD_BOUNCE_LINE] * 3)
        self.assertAlmostEqual(summary["bounce_rate"], 0.03)
        self.assertEqual(monitor.alert_reasons(summary), [])

    def test_above_three_percent_alerts(self):
        summary = monitor.parse_postfix_log_lines([SENT_LINE] * 30 + [HARD_BOUNCE_LINE])
        reasons = monitor.alert_reasons(summary)
        self.assertEqual(len(reasons), 1)
        self.assertIn("hard bounce rate", reasons[0])

    def test_gmail_421_alerts_even_when_bounce_rate_is_zero(self):
        summary = monitor.parse_postfix_log_lines([SENT_LINE, THROTTLE_421_LINE])
        reasons = monitor.alert_reasons(summary)
        self.assertEqual(reasons, ["Gmail 421 throttling observed 1x"])

    def test_build_ntfy_request_targets_dealradar_topic(self):
        summary = monitor.parse_postfix_log_lines([SENT_LINE] * 30 + [HARD_BOUNCE_LINE])
        request = monitor.build_ntfy_request(summary)
        self.assertIsNotNone(request)
        self.assertEqual(request.full_url, "http://127.0.0.1:8486/aitown-alerts")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.get_header("Title"), "aitown.tv relay bounce alert")
        self.assertIn(b"hard bounce rate", request.data)

    def test_build_ntfy_request_returns_none_when_healthy(self):
        summary = monitor.parse_postfix_log_lines([SENT_LINE])
        self.assertIsNone(monitor.build_ntfy_request(summary))

    def test_emit_ntfy_posts_and_reports_status(self):
        summary = monitor.parse_postfix_log_lines([SENT_LINE] * 30 + [HARD_BOUNCE_LINE])
        captured = {}

        def opener(request, timeout=None):
            captured["url"] = request.full_url
            return FakeResponse("ok", status=200)

        result = monitor.emit_ntfy(summary, opener=opener)
        self.assertTrue(result["sent"])
        self.assertEqual(result["status"], 200)
        self.assertEqual(captured["url"], "http://127.0.0.1:8486/aitown-alerts")

    def test_emit_ntfy_swallows_network_errors(self):
        summary = monitor.parse_postfix_log_lines([SENT_LINE] * 30 + [HARD_BOUNCE_LINE])

        def opener(request, timeout=None):
            raise OSError("network down")

        result = monitor.emit_ntfy(summary, opener=opener)
        self.assertFalse(result["sent"])
        self.assertIn("network down", result["error"])

    def test_cli_dry_run_prints_and_posts_nothing(self):
        with tempfile.NamedTemporaryFile("w", suffix=".log", delete=False) as handle:
            handle.write("\n".join([SENT_LINE] * 30 + [HARD_BOUNCE_LINE]))
            path = handle.name
        try:
            buffer = io.StringIO()
            with redirect_stdout(buffer):
                code = monitor.main(["--log", path, "--json", "--dry-run"])
            self.assertEqual(code, 0)
            payload = json.loads(buffer.getvalue())
            self.assertTrue(payload["alert_reasons"])
            self.assertEqual(payload["hard_bounces"], 1)
        finally:
            Path(path).unlink()


class OutboxPayloadTests(unittest.TestCase):
    def test_claim_payload_shape(self):
        self.assertEqual(
            daemon.outbox_claim_payload(worker_id="w1"),
            {"workerId": "w1"},
        )
        self.assertEqual(
            daemon.outbox_claim_payload(worker_id="w1", channel_number=110),
            {"workerId": "w1", "channelNumber": 110},
        )

    def test_claim_payload_requires_worker_id(self):
        with self.assertRaises(daemon.OutboxError):
            daemon.outbox_claim_payload(worker_id="  ")

    def test_ack_payload_for_sent(self):
        payload = daemon.outbox_ack_payload(
            mail_id="ch0110-mail-0001",
            status="SENT",
            channel_number=110,
            smtp_code=250,
            smtp_response="250 2.0.0 OK",
            worker_id="w1",
        )
        self.assertEqual(
            payload,
            {
                "mailId": "ch0110-mail-0001",
                "status": "sent",
                "channelNumber": 110,
                "smtpCode": 250,
                "smtpResponse": "250 2.0.0 OK",
                "workerId": "w1",
            },
        )

    def test_ack_payload_requires_bounce_type_when_bounced(self):
        with self.assertRaises(daemon.OutboxError):
            daemon.outbox_ack_payload(mail_id="m1", status="bounced")
        payload = daemon.outbox_ack_payload(
            mail_id="m1", status="bounced", bounce_type="hard", smtp_code=550
        )
        self.assertEqual(payload["bounceType"], "hard")
        self.assertEqual(payload["smtpCode"], 550)

    def test_ack_payload_rejects_bad_input(self):
        with self.assertRaises(daemon.OutboxError):
            daemon.outbox_ack_payload(mail_id="", status="sent")
        with self.assertRaises(daemon.OutboxError):
            daemon.outbox_ack_payload(mail_id="m1", status="queued")

    def test_dry_run_report_shapes_claim_and_ack(self):
        report = daemon.dry_run_report(worker_id="w1", channel_number=7)
        self.assertTrue(report["dry_run"])
        self.assertEqual(report["claim"], {"workerId": "w1", "channelNumber": 7})
        self.assertEqual(report["ack"]["sent"]["status"], "sent")
        self.assertEqual(report["ack"]["bounced"]["bounceType"], "hard")


class SendResultTests(unittest.TestCase):
    def test_bounce_type_for_code(self):
        self.assertEqual(daemon.bounce_type_for_code(550), "hard")
        self.assertEqual(daemon.bounce_type_for_code(421), "soft")
        self.assertIsNone(daemon.bounce_type_for_code(250))
        self.assertIsNone(daemon.bounce_type_for_code(None))

    def test_json_success_is_sent(self):
        parsed = daemon.parse_send_output(
            0, '{"ok": true, "smtpCode": 250, "smtpResponse": "250 2.0.0 OK"}', ""
        )
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["smtp_code"], 250)
        self.assertEqual(daemon.classify_send_result(parsed), ("sent", None))

    def test_json_550_is_hard_bounce(self):
        parsed = daemon.parse_send_output(
            0,
            '{"ok": false, "smtpCode": 550, "smtpResponse": "550 5.1.1 user unknown"}',
            "",
        )
        self.assertFalse(parsed["ok"])
        self.assertEqual(daemon.classify_send_result(parsed), ("bounced", "hard"))

    def test_plain_text_550_is_scraped_as_hard_bounce(self):
        parsed = daemon.parse_send_output(1, "550 5.1.1 <x@y.com>: user unknown", "")
        self.assertEqual(parsed["smtp_code"], 550)
        self.assertIn("550 5.1.1", parsed["smtp_response"])
        self.assertEqual(daemon.classify_send_result(parsed), ("bounced", "hard"))

    def test_421_is_soft_bounce(self):
        parsed = daemon.parse_send_output(1, "", "421 4.7.0 try again later")
        self.assertEqual(parsed["smtp_code"], 421)
        self.assertEqual(daemon.classify_send_result(parsed), ("bounced", "soft"))

    def test_clean_exit_without_reply_is_sent(self):
        parsed = daemon.parse_send_output(0, "", "")
        self.assertTrue(parsed["ok"])
        self.assertEqual(daemon.classify_send_result(parsed), ("sent", None))

    def test_nonzero_exit_without_reply_is_failed(self):
        parsed = daemon.parse_send_output(2, "", "connection reset")
        self.assertFalse(parsed["ok"])
        self.assertEqual(daemon.classify_send_result(parsed), ("failed", None))
        self.assertEqual(parsed["error"], "connection reset")

    def test_missing_send_script_reports_127(self):
        result = daemon.send_job(
            {
                "mailId": "m1",
                "fromAddress": "ch0110@aitown.tv",
                "toAddress": "a@b.com",
                "subject": "hi",
                "body": "hello",
            },
            send_script="/nonexistent/stalwart_send.py",
            runner=make_runner(),
        )
        self.assertEqual(result["exit_code"], 127)
        self.assertIn("not found", result["error"])

    def test_send_job_streams_json_stdin_to_sender(self):
        with tempfile.NamedTemporaryFile("w", suffix="stalwart_send.py", delete=False) as handle:
            handle.write("# fake sender\n")
            path = handle.name
        try:
            runner = make_runner(0, '{"ok": true, "smtpCode": 250}', "")
            result = daemon.send_job(
                {
                    "mailId": "ch0110-mail-0001",
                    "channelNumber": 110,
                    "fromAddress": "ch0110@aitown.tv",
                    "toAddress": "a@b.com",
                    "subject": "hi",
                    "body": "hello",
                },
                send_script=path,
                runner=runner,
                timeout_sec=45,
            )
            self.assertEqual(result["exit_code"], 0)
            self.assertEqual(result["smtp_code"], 250)
            self.assertEqual(runner.calls["timeout"], 45)
            self.assertEqual(runner.calls["command"][1], path)
            payload = json.loads(runner.calls["input"])
            self.assertEqual(payload["mailId"], "ch0110-mail-0001")
            self.assertEqual(payload["toAddress"], "a@b.com")
        finally:
            Path(path).unlink()

    def test_send_job_rejects_incomplete_job(self):
        with self.assertRaises(daemon.OutboxError):
            daemon.send_job({"mailId": "m1"}, send_script=__file__, runner=make_runner())


class FakeClient:
    def __init__(self, claim_response):
        self.claim_response = claim_response
        self.claimed_with = None
        self.acks = []

    def claim(self, *, worker_id, channel_number=None):
        self.claimed_with = {"worker_id": worker_id, "channel_number": channel_number}
        return self.claim_response

    def ack(self, payload):
        self.acks.append(payload)
        return {"ok": True, "mailId": payload["mailId"]}


JOB = {
    "mailId": "ch0110-mail-0001",
    "channelNumber": 110,
    "fromAddress": "ch0110@aitown.tv",
    "toAddress": "a@b.com",
    "subject": "hello",
    "body": "hi there",
}


class ClaimCycleTests(unittest.TestCase):
    def setUp(self):
        self.script = tempfile.NamedTemporaryFile("w", suffix="stalwart_send.py", delete=False)
        self.script.write("# fake sender\n")
        self.script.close()

    def tearDown(self):
        Path(self.script.name).unlink()

    def test_claim_send_ack_sent(self):
        client = FakeClient({"ok": True, "job": dict(JOB)})
        runner = make_runner(0, '{"ok": true, "smtpCode": 250, "smtpResponse": "250 2.0.0 OK"}')
        outcome = daemon.claim_and_send_once(
            client, worker_id="w1", send_script=self.script.name, runner=runner
        )
        self.assertTrue(outcome["claimed"])
        self.assertEqual(outcome["status"], "sent")
        self.assertEqual(client.claimed_with, {"worker_id": "w1", "channel_number": None})
        self.assertEqual(len(client.acks), 1)
        self.assertEqual(client.acks[0]["mailId"], "ch0110-mail-0001")
        self.assertEqual(client.acks[0]["status"], "sent")
        self.assertNotIn("bounceType", client.acks[0])

    def test_hard_bounce_ack_carries_bounce_type(self):
        client = FakeClient({"ok": True, "job": dict(JOB)})
        runner = make_runner(1, "550 5.1.1 user unknown", "")
        outcome = daemon.claim_and_send_once(
            client, worker_id="w1", send_script=self.script.name, runner=runner
        )
        self.assertEqual(outcome["status"], "bounced")
        self.assertEqual(client.acks[0]["bounceType"], "hard")
        self.assertEqual(client.acks[0]["smtpCode"], 550)
        self.assertEqual(client.acks[0]["channelNumber"], 110)

    def test_deferred_421_acks_as_soft_bounce(self):
        client = FakeClient({"ok": True, "job": dict(JOB)})
        runner = make_runner(1, "421 4.7.0 try again later", "")
        outcome = daemon.claim_and_send_once(
            client, worker_id="w1", send_script=self.script.name, runner=runner
        )
        self.assertEqual(outcome["status"], "bounced")
        self.assertEqual(client.acks[0]["bounceType"], "soft")

    def test_failed_send_acks_failed_with_error(self):
        client = FakeClient({"ok": True, "job": dict(JOB)})
        runner = make_runner(3, "", "smtp connection dropped")
        daemon.claim_and_send_once(
            client, worker_id="w1", send_script=self.script.name, runner=runner
        )
        self.assertEqual(client.acks[0]["status"], "failed")
        self.assertIn("smtp connection dropped", client.acks[0]["error"])

    def test_tripped_brake_skips_send_and_ack(self):
        client = FakeClient({"ok": False, "tripped": True, "job": None, "reason": "brake"})
        runner = make_runner(0, "")
        outcome = daemon.claim_and_send_once(
            client, worker_id="w1", send_script=self.script.name, runner=runner
        )
        self.assertFalse(outcome["claimed"])
        self.assertTrue(outcome["tripped"])
        self.assertNotIn("input", runner.calls)
        self.assertEqual(client.acks, [])

    def test_empty_queue_does_nothing(self):
        client = FakeClient({"ok": False, "tripped": False, "job": None, "reason": "empty"})
        outcome = daemon.claim_and_send_once(
            client, worker_id="w1", send_script=self.script.name, runner=make_runner()
        )
        self.assertFalse(outcome["claimed"])
        self.assertEqual(outcome["reason"], "empty")
        self.assertEqual(client.acks, [])


class ClientTests(unittest.TestCase):
    def test_client_claim_posts_worker_id_with_admin_header(self):
        captured = {}

        def opener(request, timeout=None):
            captured["url"] = request.full_url
            captured["headers"] = dict(request.header_items())
            captured["body"] = json.loads(request.data.decode("utf-8"))
            return FakeResponse('{"ok": true, "job": null}')

        client = daemon.StalwartClient("https://aitown.tv", "secret-token", opener=opener)
        client.claim(worker_id="w1", channel_number=110)
        self.assertEqual(captured["url"], "https://aitown.tv/admin-api/comms/stalwart/claim")
        self.assertEqual(captured["body"], {"workerId": "w1", "channelNumber": 110})
        headers = {k.lower(): v for k, v in captured["headers"].items()}
        self.assertEqual(headers["x-admin-token"], "secret-token")
        self.assertNotIn("secret-token", captured["url"])

    def test_client_refuses_plain_http_off_loopback(self):
        with self.assertRaises(daemon.OrchestratorError):
            daemon.StalwartClient("http://aitown.tv", "t")

    def test_cli_dry_run_needs_no_token_and_prints_payloads(self):
        buffer = io.StringIO()
        with redirect_stdout(buffer), mock.patch.dict("os.environ", {}, clear=True):
            code = daemon.main(["--dry-run", "--worker-id", "w1"])
        self.assertEqual(code, 0)
        output = buffer.getvalue()
        self.assertIn('"workerId": "w1"', output)
        self.assertIn("stalwart_send.py", output)


if __name__ == "__main__":
    unittest.main()
