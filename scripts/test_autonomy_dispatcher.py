#!/usr/bin/env python3
"""Unit tests for scripts/autonomy_dispatcher.py (US-004)."""

from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import autonomy_dispatcher as ad  # noqa: E402

NOW = 1_800_000_000_000  # arbitrary fixed clock
DAY_MS = 24 * 3_600_000


def early_bird(**overrides):
    profile = {
        "channelNumber": 110,
        "hubSlug": "ballantyne",
        "casing": "lowercase",
        "lengthStyle": "short",
        "ratingBias": "balanced",
        "chronotype": "early_bird",
        "activeHourStart": 6,
        "activeHourEnd": 19,
        "preferredSubreddits": ["r/charlotte"],
    }
    profile.update(overrides)
    return profile


def idle_status(**overrides):
    status = {
        "ok": True,
        "channelNumber": 110,
        "status": "idle",
        "quarantined": False,
        "activeJobId": None,
        "lastJobAt": NOW - 3 * DAY_MS,
    }
    status.update(overrides)
    return status


class FakeResponse:
    def __init__(self, payload) -> None:
        self._body = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc_info) -> bool:
        return False


class FakeClient:
    """Records GETs/POSTs; serves canned profile/status/history/feeds/presence per channel."""

    def __init__(
        self,
        profiles=None,
        statuses=None,
        history=None,
        fail_channels=(),
        feeds=None,
        extracted=None,
    ) -> None:
        self.profiles = profiles or {}
        self.statuses = statuses or {}
        self.history = history or {}
        self.fail_channels = set(fail_channels)
        self.feeds = feeds or {}
        self.extracted = extracted or {}
        self.calls: list[tuple[str, object]] = []
        self.enqueued: list[dict] = []

    def get_profile(self, channel_number):
        self.calls.append(("profile", channel_number))
        if channel_number in self.fail_channels:
            raise urllib.error.HTTPError("url", 500, "boom", {}, io.BytesIO(b""))
        return self.profiles.get(channel_number, {"ok": False})

    def get_status(self, channel_number):
        self.calls.append(("status", channel_number))
        return self.statuses.get(channel_number, {"ok": False})

    def get_history(self, channel_number, limit=5):
        self.calls.append(("history", channel_number))
        raw = self.history.get(channel_number, [])
        if isinstance(raw, dict):
            return raw
        return {"ok": True, "items": raw}

    def get_feeds(self, hub=None, limit=10):
        self.calls.append(("feeds", hub))
        return {"ok": True, "items": list(self.feeds.get(hub, []))}

    def extract_presence(self, ch=None, limit=10, *, bypass_sampling_for_test=None):
        self.calls.append(("extract", ch))
        created = list(self.extracted.get(ch, []))
        return {
            "ok": True,
            "extractedCount": len(created),
            "skippedCount": 0,
            "created": created,
            "skipped": [],
        }

    def enqueue_task(self, channel_number, prompt):
        self.calls.append(("run", channel_number))
        self.enqueued.append({"channelNumber": channel_number, "prompt": prompt})
        return {"ok": True, "job": {"jobId": f"ch{channel_number:04d}-job-0001"}}


def decide(profile, status, hour=10, now_ms=NOW):
    return ad.select_eligible_trigger(profile, status, hour, now_ms)


class ActiveHourGatingTests(unittest.TestCase):
    def test_inside_window_is_eligible(self):
        res = decide(early_bird(), idle_status(), hour=7)
        self.assertTrue(res["eligible"])
        self.assertIsNone(res["reason"])
        self.assertIn("Resident ch0110", res["prompt"])

    def test_outside_window_skips(self):
        res = decide(early_bird(), idle_status(), hour=3)
        self.assertFalse(res["eligible"])
        self.assertEqual(res["reason"], "outside_active_hours")
        self.assertIsNone(res["prompt"])

    def test_window_boundaries_are_inclusive(self):
        self.assertTrue(decide(early_bird(), idle_status(), hour=6)["eligible"])
        self.assertTrue(decide(early_bird(), idle_status(), hour=19)["eligible"])
        self.assertFalse(decide(early_bird(), idle_status(), hour=20)["eligible"])

    def test_night_owl_window_wraps_past_midnight(self):
        owl = early_bird(chronotype="night_owl", activeHourStart=13, activeHourEnd=1)
        self.assertTrue(decide(owl, idle_status(), hour=23)["eligible"])
        self.assertTrue(decide(owl, idle_status(), hour=1)["eligible"])
        self.assertFalse(decide(owl, idle_status(), hour=5)["eligible"])

    def test_missing_active_hours_fails_closed(self):
        bare = early_bird()
        del bare["activeHourStart"]
        del bare["activeHourEnd"]
        res = decide(bare, idle_status())
        self.assertFalse(res["eligible"])
        self.assertEqual(res["reason"], "no_active_hours")

    def test_missing_profile_or_status_fails_closed(self):
        self.assertEqual(decide(None, idle_status())["reason"], "profile_unavailable")
        self.assertEqual(decide(early_bird(), None)["reason"], "status_unavailable")


class CooldownTests(unittest.TestCase):
    def test_posted_two_hours_ago_skips(self):
        res = decide(early_bird(), idle_status(lastPostAt=NOW - 2 * 3_600_000))
        self.assertFalse(res["eligible"])
        self.assertEqual(res["reason"], "posted_within_24h")
        self.assertGreater(res["cooldownRemainingMs"], 0)
        self.assertLessEqual(res["cooldownRemainingMs"], 24 * 3_600_000)

    def test_posted_twenty_five_hours_ago_is_eligible(self):
        res = decide(early_bird(), idle_status(lastPostAt=NOW - 25 * 3_600_000))
        self.assertTrue(res["eligible"])

    def test_exactly_24h_ago_is_eligible(self):
        res = decide(early_bird(), idle_status(lastPostAt=NOW - DAY_MS))
        self.assertTrue(res["eligible"])

    def test_profile_side_last_post_also_counts(self):
        profile = early_bird(lastPostAt=NOW - 3_600_000)
        res = decide(profile, idle_status())
        self.assertFalse(res["eligible"])
        self.assertEqual(res["reason"], "posted_within_24h")

    def test_no_post_history_is_eligible(self):
        res = decide(early_bird(), idle_status(lastJobAt=None))
        self.assertTrue(res["eligible"])


class BusyAndQuarantineTests(unittest.TestCase):
    def test_running_status_skips_busy(self):
        res = decide(early_bird(), idle_status(status="running"))
        self.assertFalse(res["eligible"])
        self.assertEqual(res["reason"], "busy")

    def test_claimed_status_skips_busy(self):
        self.assertEqual(decide(early_bird(), idle_status(status="claimed"))["reason"], "busy")

    def test_active_job_id_skips_busy(self):
        res = decide(early_bird(), idle_status(activeJobId="ch0110-job-0001"))
        self.assertEqual(res["reason"], "busy")

    def test_idle_with_finished_job_is_not_busy(self):
        res = decide(early_bird(), idle_status(lastJobId="ch0110-job-0001"))
        self.assertTrue(res["eligible"])

    def test_quarantined_status_skips(self):
        self.assertEqual(
            decide(early_bird(), idle_status(status="quarantined"))["reason"], "quarantined"
        )

    def test_quarantined_flag_skips(self):
        self.assertEqual(
            decide(early_bird(), idle_status(quarantined=True))["reason"], "quarantined"
        )

    def test_quarantine_beats_busy_and_hours(self):
        res = decide(early_bird(), idle_status(status="quarantined", activeJobId="x"), hour=3)
        self.assertEqual(res["reason"], "quarantined")


class PromptTests(unittest.TestCase):
    def test_prompt_carries_voice_and_fail_closed_rules(self):
        prompt = ad.build_task_prompt(early_bird())
        self.assertIn("lowercase", prompt)
        self.assertIn("short", prompt)
        self.assertIn("6:00-19:00", prompt)
        self.assertIn("Do NOT post", prompt)
        self.assertIn("{\"draftText\":", prompt)

    def test_prompt_includes_recent_inbound_subject(self):
        prompt = ad.build_task_prompt(
            early_bird(), [{"direction": "inbound", "subject": "cortado recommendation?"}]
        )
        self.assertIn("cortado recommendation?", prompt)

    def test_prompt_length_is_bounded(self):
        prompt = ad.build_task_prompt(early_bird(), [{"subject": "x" * 5000}])
        self.assertLessEqual(len(prompt), ad.MAX_PROMPT_CHARS)


class ChannelParsingTests(unittest.TestCase):
    def test_comma_list(self):
        self.assertEqual(ad.parse_channels("110, 442,110"), [110, 442])

    def test_sample_alias(self):
        self.assertEqual(ad.parse_channels("sample"), list(ad.SAMPLE_CHANNELS))

    def test_empty_falls_back_to_sample(self):
        self.assertEqual(ad.parse_channels(""), list(ad.SAMPLE_CHANNELS))

    def test_out_of_range_rejected(self):
        with self.assertRaises(ad.DispatcherError):
            ad.parse_channels("0")
        with self.assertRaises(ad.DispatcherError):
            ad.parse_channels("1621")

    def test_non_numeric_rejected(self):
        with self.assertRaises(ad.DispatcherError):
            ad.parse_channels("abc")


class DispatchOnceTests(unittest.TestCase):
    def setUp(self):
        self.profiles = {110: early_bird(), 442: early_bird(channelNumber=442)}
        self.statuses = {110: idle_status(), 442: idle_status(channelNumber=442)}

    def test_eligible_channel_enqueues_one_task_job(self):
        client = FakeClient(self.profiles, self.statuses)
        results = ad.dispatch_once(
            client, [110, 442], now_ms=NOW, local_hour=10, pause_sec=0, max_jobs=3
        )
        self.assertEqual([r["action"] for r in results], ["enqueued", "enqueued"])
        self.assertEqual([c["channelNumber"] for c in client.enqueued], [110, 442])
        self.assertEqual(results[0]["jobId"], "ch0110-job-0001")

    def test_enqueue_payload_is_mode_task(self):
        captured = {}

        class PayloadClient(FakeClient):
            def enqueue_task(self, channel_number, prompt):
                captured["channel"] = channel_number
                captured["prompt"] = prompt
                return {"ok": True, "job": {"jobId": "j1"}}

        ad.dispatch_once(
            PayloadClient(self.profiles, self.statuses),
            [110],
            now_ms=NOW,
            local_hour=10,
            pause_sec=0,
        )
        self.assertEqual(captured["channel"], 110)
        self.assertIn("lowercase", captured["prompt"])

    def test_real_client_posts_mode_task_to_computer_run(self):
        seen: dict = {}

        def opener(request, timeout=None):
            seen["url"] = request.full_url
            seen["method"] = request.get_method()
            seen["body"] = json.loads(request.data.decode("utf-8"))
            seen["token"] = request.get_header("X-admin-token")
            return FakeResponse({"ok": True, "job": {"jobId": "j1"}})

        client = ad.DispatcherClient("http://127.0.0.1:8808", "tok", opener=opener)
        client.enqueue_task(110, "draft only")
        self.assertEqual(seen["url"], "http://127.0.0.1:8808/admin-api/computer/run")
        self.assertEqual(seen["method"], "POST")
        self.assertEqual(seen["body"]["mode"], "task")
        self.assertEqual(seen["body"]["channelNumber"], 110)
        self.assertEqual(seen["token"], "tok")

    def test_real_client_refuses_non_loopback_http(self):
        with self.assertRaises(ad.OrchestratorError):
            ad.DispatcherClient("http://aitown.tv", "tok")

    def test_dispatch_never_calls_external_publish_paths(self):
        client = FakeClient(self.profiles, self.statuses)
        ad.dispatch_once(client, [110], now_ms=NOW, local_hour=10, pause_sec=0)
        self.assertEqual([call[0] for call in client.calls if call[0] == "run"], ["run"])
        self.assertEqual(len(client.enqueued), 1)

    def test_dry_run_enqueues_nothing(self):
        client = FakeClient(self.profiles, self.statuses)
        results = ad.dispatch_once(
            client, [110, 442], now_ms=NOW, local_hour=10, dry_run=True, pause_sec=0
        )
        self.assertEqual([r["action"] for r in results], ["dry_run", "dry_run"])
        self.assertEqual(client.enqueued, [])
        self.assertFalse([c for c in client.calls if c[0] == "run"])
        self.assertTrue(all(r["prompt"] for r in results))

    def test_ineligible_channel_is_skipped_without_run(self):
        client = FakeClient(self.profiles, self.statuses)
        results = ad.dispatch_once(client, [110], now_ms=NOW, local_hour=3, pause_sec=0)
        self.assertEqual(results[0]["reason"], "outside_active_hours")
        self.assertEqual(client.enqueued, [])

    def test_fetch_failure_fails_closed(self):
        client = FakeClient(self.profiles, self.statuses, fail_channels={110})
        results = ad.dispatch_once(client, [110], now_ms=NOW, local_hour=10, pause_sec=0)
        self.assertFalse(results[0]["eligible"])
        self.assertTrue(results[0]["reason"].startswith("fetch_failed"))
        self.assertEqual(client.enqueued, [])

    def test_max_jobs_paces_the_batch(self):
        client = FakeClient(self.profiles, self.statuses)
        sleeps: list[float] = []
        results = ad.dispatch_once(
            client,
            [110, 442],
            now_ms=NOW,
            local_hour=10,
            max_jobs=1,
            pause_sec=5,
            sleeper=sleeps.append,
        )
        self.assertEqual([r["action"] for r in results], ["enqueued", "skip"])
        self.assertEqual(results[1]["reason"], "max_jobs_reached")
        self.assertEqual(len(client.enqueued), 1)
        self.assertEqual(sleeps, [])

    def test_http_200_ok_false_raises_dispatcher_error_in_client(self):
        def opener(_request, timeout=None):
            return FakeResponse({"ok": False, "error": "resident missing"})

        client = ad.DispatcherClient("http://127.0.0.1:8808", "tok", opener=opener)
        with self.assertRaises(ad.DispatcherError) as ctx:
            client.get_profile(110)
        self.assertIn("resident missing", str(ctx.exception))

    def test_http_200_ok_false_fails_closed_in_dispatch_once(self):
        def opener(request, timeout=None):
            if "/presence/profile" in request.full_url:
                return FakeResponse({"ok": False, "error": "disabled"})
            return FakeResponse({"ok": True})

        client = ad.DispatcherClient("http://127.0.0.1:8808", "tok", opener=opener)
        results = ad.dispatch_once(client, [110], now_ms=NOW, local_hour=10, pause_sec=0)
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["action"], "skip")
        self.assertFalse(results[0]["eligible"])
        self.assertEqual(results[0]["reason"], "fetch_failed: DispatcherError")

    def test_enqueue_ok_false_fails_closed_without_counting_enqueued(self):
        class RejectEnqueueClient(FakeClient):
            def enqueue_task(self, channel_number, prompt):
                self.calls.append(("run", channel_number))
                return {"ok": False, "error": "queue full"}

        client = RejectEnqueueClient(self.profiles, self.statuses)
        results = ad.dispatch_once(client, [110], now_ms=NOW, local_hour=10, pause_sec=0)
        self.assertEqual(results[0]["action"], "skip")
        self.assertFalse(results[0]["eligible"])
        self.assertIn("enqueue_rejected", results[0]["reason"])
        self.assertEqual(client.enqueued, [])

    def test_default_dispatch_does_not_call_extract_or_feeds(self):
        client = FakeClient(
            self.profiles,
            self.statuses,
            feeds={"ballantyne": [{"title": "I-485 lane closed", "severity": "moderate"}]},
            extracted={110: [{"placeName": "Not Just Coffee", "draftText": "morning espresso"}]},
        )
        results = ad.dispatch_once(client, [110], now_ms=NOW, local_hour=10, pause_sec=0)
        self.assertEqual(results[0]["action"], "enqueued")
        self.assertFalse(any(kind in ("extract", "feeds") for kind, _ in client.calls))

    def test_extract_presence_wires_visits_and_local_feeds_into_prompt(self):
        wrapped = {
            "channelNumber": 110,
            "hubSlug": "greenville",
            "lastDraftAt": NOW - 2 * DAY_MS,
            "voice": early_bird(hubSlug=None),
        }
        client = FakeClient(
            {110: wrapped},
            {110: idle_status()},
            history={110: {"ok": True, "items": [{"direction": "inbound", "subject": "coffee chat?"}]}},
            feeds={"greenville": [{"title": "Swamp Rabbit trail detour", "severity": "minor"}]},
            extracted={
                110: [
                    {
                        "draftId": "d-1",
                        "placeName": "Methodical Coffee",
                        "draftText": "quiet cortado at methodical coffee before errands",
                    }
                ]
            },
        )
        results = ad.dispatch_once(
            client,
            [110],
            now_ms=NOW,
            local_hour=10,
            extract_presence=True,
            pause_sec=0,
        )
        self.assertEqual(results[0]["action"], "enqueued")
        self.assertEqual(results[0]["extractedCount"], 1)
        prompt = results[0]["prompt"]
        self.assertIn("Resident ch0110 in greenville.", prompt)
        self.assertIn("Methodical Coffee", prompt)
        self.assertIn("Swamp Rabbit trail detour", prompt)
        self.assertIn("coffee chat?", prompt)
        self.assertIn("Do NOT post, publish", prompt)
        self.assertIn(("extract", 110), client.calls)
        self.assertIn(("feeds", "greenville"), client.calls)

    def test_extract_presence_dry_run_skips_extract_mutation(self):
        client = FakeClient(
            self.profiles,
            self.statuses,
            feeds={"ballantyne": [{"title": "I-485 lane closed", "severity": "moderate"}]},
            extracted={110: [{"placeName": "Not Just Coffee", "draftText": "morning espresso"}]},
        )
        results = ad.dispatch_once(
            client,
            [110],
            now_ms=NOW,
            local_hour=10,
            dry_run=True,
            extract_presence=True,
            pause_sec=0,
        )
        self.assertEqual(results[0]["action"], "dry_run")
        self.assertFalse(any(kind in ("extract", "run") for kind, _ in client.calls))
        self.assertIn(("feeds", "ballantyne"), client.calls)
        self.assertIn("I-485 lane closed", results[0]["prompt"])

    def test_extract_presence_and_feeds_errors_fail_closed_cleanly(self):
        class FlakyExtractClient(FakeClient):
            def get_feeds(self, hub=None, limit=10):
                raise urllib.error.HTTPError("url", 503, "down", {}, io.BytesIO(b""))

            def extract_presence(self, ch=None, limit=10, *, bypass_sampling_for_test=None):
                raise ad.DispatcherError("extract unavailable")

        client = FlakyExtractClient(self.profiles, self.statuses)
        results = ad.dispatch_once(
            client,
            [110],
            now_ms=NOW,
            local_hour=10,
            extract_presence=True,
            pause_sec=0,
        )
        self.assertEqual(results[0]["action"], "enqueued")
        self.assertEqual(results[0]["extractedCount"], 0)

    def test_real_client_extract_evaluate_and_feeds_endpoints(self):
        requests: list[dict] = []

        def opener(request, timeout=None):
            requests.append(
                {
                    "url": request.full_url,
                    "method": request.get_method(),
                    "body": json.loads(request.data.decode("utf-8")) if request.data else None,
                    "token": request.get_header("X-admin-token"),
                }
            )
            return FakeResponse({"ok": True, "items": []})

        client = ad.DispatcherClient("http://127.0.0.1:8808", "tok", opener=opener)
        client.extract_presence(ch=110, limit=15, bypass_sampling_for_test=True)
        client.evaluate_presence(
            110,
            "quiet morning coffee at not just coffee",
            location={"ipClass": "residential_home", "originMode": "home", "gpsLat": 35.0, "gpsLng": -80.8},
            visit={"visitId": "v1", "placeKey": "njc", "placeName": "Not Just Coffee"},
            local_hour=10,
        )
        client.get_feeds(hub="ballantyne", limit=5)

        self.assertEqual(requests[0]["method"], "POST")
        self.assertEqual(requests[0]["url"], "http://127.0.0.1:8808/admin-api/presence/extract")
        self.assertEqual(requests[0]["body"], {"limit": 15, "ch": 110, "bypassSamplingForTest": True})
        self.assertEqual(requests[1]["method"], "POST")
        self.assertEqual(requests[1]["url"], "http://127.0.0.1:8808/admin-api/presence/evaluate")
        self.assertEqual(requests[1]["body"]["channelNumber"], 110)
        self.assertEqual(requests[1]["body"]["localHour"], 10)
        self.assertEqual(requests[2]["method"], "GET")
        self.assertEqual(requests[2]["url"], "http://127.0.0.1:8808/admin-api/feeds?limit=5&hub=ballantyne")


class CliTests(unittest.TestCase):
    def build(self):
        return FakeClient(
            {110: early_bird(), 442: early_bird(channelNumber=442)},
            {110: idle_status(), 442: idle_status(channelNumber=442, status="running")},
        )

    def run_main(self, argv, *, local_hour: int = 10, client=None, environ=None):
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()
        active_client = self.build() if client is None else client
        with (
            mock.patch.object(ad, "local_hour_now", return_value=local_hour),
            mock.patch.object(ad.time, "time", return_value=NOW / 1000.0),
            redirect_stdout(stdout_buf),
            redirect_stderr(stderr_buf),
        ):
            code = ad.main(
                argv,
                client=active_client,
                environ=environ,
                sleeper=lambda _s: None,
            )
        self.last_stderr = stderr_buf.getvalue()
        return code, stdout_buf.getvalue()

    def test_dry_run_output(self):
        code, output = self.run_main(["--once", "--dry-run", "--channels", "110,442"])
        self.assertEqual(code, 0)
        self.assertIn("[ch0110] dry-run: would enqueue mode=task", output)
        self.assertIn("[ch0442] skip: busy", output)
        self.assertIn("0 enqueued", output)
        self.assertIn("1 dry-run eligible", output)

    def test_outside_active_hours_skips_in_cli(self):
        code, output = self.run_main(
            ["--once", "--dry-run", "--channels", "110"], local_hour=3
        )
        self.assertEqual(code, 0)
        self.assertIn("[ch0110] skip: outside_active_hours", output)
        self.assertIn("0 dry-run eligible", output)

    def test_json_output_is_pure_valid_json(self):
        code, output = self.run_main(["--once", "--dry-run", "--channels", "110", "--json"])
        self.assertEqual(code, 0)
        self.assertEqual(self.last_stderr, "")
        self.assertNotIn("summary:", output)
        payload = json.loads(output)
        self.assertEqual(payload[0]["channelNumber"], 110)
        self.assertEqual(payload[0]["action"], "dry_run")

    def test_extract_presence_cli_flag_passes_through(self):
        client = FakeClient(
            {110: early_bird()},
            {110: idle_status()},
            feeds={"ballantyne": [{"title": "SouthPark road work", "severity": "minor"}]},
            extracted={110: [{"placeName": "Not Just Coffee", "draftText": "iced latte stop"}]},
        )
        code, output = self.run_main(
            ["--once", "--channels", "110", "--extract-presence", "--pause-sec", "0", "--json"],
            client=client,
        )
        self.assertEqual(code, 0)
        payload = json.loads(output)
        self.assertEqual(payload[0]["action"], "enqueued")
        self.assertEqual(payload[0]["extractedCount"], 1)
        self.assertIn(("extract", 110), client.calls)
        self.assertIn(("feeds", "ballantyne"), client.calls)

    def test_bad_channel_exits_two(self):
        code, _ = self.run_main(["--once", "--channels", "nope"])
        self.assertEqual(code, 2)
        self.assertIn("invalid channel", self.last_stderr)

    def test_bad_token_file_permissions_exits_two_without_traceback(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok_path = Path(tmp) / "bad.tok"
            tok_path.write_text("super-secret-admin-token\n", encoding="utf-8")
            os.chmod(tok_path, 0o644)
            stdout_buf = io.StringIO()
            stderr_buf = io.StringIO()
            with (
                mock.patch.object(ad, "local_hour_now", return_value=10),
                mock.patch.object(ad.time, "time", return_value=NOW / 1000.0),
                redirect_stdout(stdout_buf),
                redirect_stderr(stderr_buf),
            ):
                code = ad.main(
                    ["--once", "--channels", "110", "--token-file", str(tok_path)],
                    environ={},
                    sleeper=lambda _s: None,
                )
            self.assertEqual(code, 2)
            self.assertIn("0600", stderr_buf.getvalue())
            self.assertNotIn("Traceback", stderr_buf.getvalue())
            self.assertNotIn("super-secret-admin-token", stdout_buf.getvalue() + stderr_buf.getvalue())

    def test_non_loopback_http_url_exits_two_without_traceback(self):
        with tempfile.TemporaryDirectory() as tmp:
            tok_path = Path(tmp) / "good.tok"
            tok_path.write_text("super-secret-admin-token\n", encoding="utf-8")
            os.chmod(tok_path, 0o600)
            stdout_buf = io.StringIO()
            stderr_buf = io.StringIO()
            with (
                mock.patch.object(ad, "local_hour_now", return_value=10),
                mock.patch.object(ad.time, "time", return_value=NOW / 1000.0),
                redirect_stdout(stdout_buf),
                redirect_stderr(stderr_buf),
            ):
                code = ad.main(
                    [
                        "--once",
                        "--channels",
                        "110",
                        "--base-url",
                        "http://192.168.0.95:8808",
                        "--token-file",
                        str(tok_path),
                    ],
                    environ={},
                    sleeper=lambda _s: None,
                )
            self.assertEqual(code, 2)
            self.assertIn("https outside loopback", stderr_buf.getvalue())
            self.assertNotIn("Traceback", stderr_buf.getvalue())
            self.assertNotIn("super-secret-admin-token", stdout_buf.getvalue() + stderr_buf.getvalue())

    def test_format_decisions_lines(self):
        lines = ad.format_decisions(
            [
                {"channelNumber": 110, "action": "enqueued", "jobId": "j1"},
                {"channelNumber": 442, "action": "skip", "reason": "quarantined"},
            ]
        )
        self.assertEqual(lines[0], "[ch0110] enqueued mode=task job=j1")
        self.assertEqual(lines[1], "[ch0442] skip: quarantined")


class HelperTests(unittest.TestCase):
    def test_hour_window_wrap(self):
        self.assertTrue(ad.is_hour_within_active_window(0, 22, 3))
        self.assertFalse(ad.is_hour_within_active_window(12, 22, 3))
        self.assertTrue(ad.is_hour_within_active_window(20, 9, 22))
        self.assertFalse(ad.is_hour_within_active_window(25, 9, 22))  # 25 -> 01:00

    def test_local_hour_now_is_deterministic_with_frozen_clock(self):
        # 1_800_000_000_000 ms == 2027-01-15 08:00:00 UTC == 03:00:00 America/New_York
        self.assertEqual(ad.local_hour_now(NOW, timezone="America/New_York"), 3)
        self.assertEqual(ad.local_hour_now(NOW, timezone="UTC"), 8)

    def test_normalize_profile_nested_shapes_and_preserves_top_level_fields(self):
        self.assertEqual(ad.normalize_profile({"ok": True, "voice": {"channelNumber": 1}})["channelNumber"], 1)
        self.assertEqual(ad.normalize_profile({"profile": {"channelNumber": 2}})["channelNumber"], 2)
        self.assertIsNone(ad.normalize_profile({"ok": False, "voice": {"channelNumber": 3}}))
        self.assertIsNone(ad.normalize_profile(None))

        unwrapped = ad.normalize_profile(
            {
                "channelNumber": 110,
                "hubSlug": "greenville",
                "lastDraftAt": NOW - 5000,
                "voice": {
                    "channelNumber": 110,
                    "casing": "lowercase",
                    "lengthStyle": "short",
                },
            }
        )
        self.assertEqual(unwrapped["hubSlug"], "greenville")
        self.assertEqual(unwrapped["lastDraftAt"], NOW - 5000)
        self.assertIn("Resident ch0110 in greenville.", ad.build_voice_context(unwrapped))

    def test_recent_inbound_prefers_items_then_fallbacks(self):
        from_items = ad._recent_inbound(
            {
                "ok": True,
                "items": [{"direction": "inbound", "subject": "from items"}],
                "messages": [{"direction": "inbound", "subject": "from messages"}],
            }
        )
        self.assertEqual([m["subject"] for m in from_items], ["from items"])

        from_messages = ad._recent_inbound(
            {
                "messages": [
                    {"direction": "outbound", "subject": "skip me"},
                    {"direction": "inbound", "subject": "keep me"},
                ]
            }
        )
        self.assertEqual([m["subject"] for m in from_messages], ["keep me"])

        from_comms = ad._recent_inbound({"comms": [{"direction": "inbound", "subject": "from comms"}]})
        self.assertEqual([m["subject"] for m in from_comms], ["from comms"])

        from_history = ad._recent_inbound({"history": [{"direction": "inbound", "subject": "from history"}]})
        self.assertEqual([m["subject"] for m in from_history], ["from history"])

        self.assertEqual(ad._recent_inbound({"items": "not-a-list"}), [])
        self.assertEqual(ad._recent_inbound(None), [])


class PeerGraphIntegrationTests(unittest.TestCase):
    def test_select_internal_peers_filters_external_self_and_spoofed_emails(self):
        peers = ad.select_internal_peers(
            {
                "ok": True,
                "suggestions": [
                    {"channelNumber": 110, "email": "ch0110@aitown.tv", "name": "Self"},
                    {"channelNumber": 111, "email": "ch0111@aitown.tv", "name": "Nora", "hubSlug": "ballantyne", "score": 90},
                    {"channelNumber": 111, "email": "ch0111@aitown.tv", "name": "Dup Nora"},
                    {"channelNumber": 112, "email": "evil@gmail.com", "name": "External"},
                    {"channelNumber": 113, "email": "ch0113@aitown.tv <evil@example.com>", "name": "Spoof"},
                    {"channelNumber": 114, "email": "nobody@aitown.tv", "name": "NonChannel"},
                    {"channelNumber": 442, "email": "CH0442@AITOWN.TV", "name": "Alex", "hubSlug": "dilworth", "score": 50},
                ],
            },
            sender_channel=110,
            limit=5,
        )
        self.assertEqual([p["email"] for p in peers], ["ch0111@aitown.tv", "ch0442@aitown.tv"])
        self.assertEqual([p["channelNumber"] for p in peers], [111, 442])

    def test_build_task_prompt_surfaces_only_internal_peers_and_keeps_hard_rules(self):
        prompt = ad.build_task_prompt(
            early_bird(),
            peers=[
                {"channelNumber": 111, "email": "ch0111@aitown.tv", "name": "Nora", "hubSlug": "ballantyne"},
                {"channelNumber": 999, "email": "external@gmail.com", "name": "Outside"},
            ],
        )
        self.assertIn("ch0111@aitown.tv (Nora, ballantyne)", prompt)
        self.assertNotIn("external@gmail.com", prompt)
        self.assertIn("Do NOT post, publish, send, reply, email, or DM", prompt)

    def test_real_client_get_peers_and_suggest_peers_endpoints(self):
        requests: list[dict] = []

        def opener(request, timeout=None):
            requests.append(
                {
                    "url": request.full_url,
                    "method": request.get_method(),
                    "body": json.loads(request.data.decode("utf-8")) if request.data else None,
                    "token": request.get_header("X-admin-token"),
                }
            )
            return FakeResponse({"ok": True, "peers": [], "suggestions": []})

        client = ad.DispatcherClient("http://127.0.0.1:8808", "tok", opener=opener)
        client.get_peers(110, limit=5, include_cross_hub=False)
        client.suggest_peers(110, limit=3, include_cross_hub=True)

        self.assertEqual(requests[0]["method"], "GET")
        self.assertEqual(
            requests[0]["url"],
            "http://127.0.0.1:8808/admin-api/comms/peers?ch=110&limit=5&includeCrossHub=false",
        )
        self.assertEqual(requests[1]["method"], "POST")
        self.assertEqual(requests[1]["url"], "http://127.0.0.1:8808/admin-api/comms/peers/suggest")
        self.assertEqual(
            requests[1]["body"],
            {"channelNumber": 110, "limit": 3, "includeCrossHub": True},
        )

    def test_dispatch_once_calls_suggest_peers_and_rejects_external_emails(self):
        class PeerClient(FakeClient):
            def suggest_peers(self, channel_number, limit=5, include_cross_hub=True):
                self.calls.append(("suggest_peers", channel_number))
                return {
                    "ok": True,
                    "suggestions": [
                        {"channelNumber": 111, "email": "ch0111@aitown.tv", "name": "Nora", "hubSlug": "ballantyne"},
                        {"channelNumber": 112, "email": "leak@gmail.com", "name": "External"},
                    ],
                }

        client = PeerClient({110: early_bird()}, {110: idle_status()})
        results = ad.dispatch_once(client, [110], now_ms=NOW, local_hour=10, pause_sec=0)
        self.assertEqual(results[0]["action"], "enqueued")
        self.assertIn(("suggest_peers", 110), client.calls)
        self.assertEqual(results[0]["suggestedPeers"], ["ch0111@aitown.tv"])
        self.assertIn("ch0111@aitown.tv", results[0]["prompt"])
        self.assertNotIn("leak@gmail.com", results[0]["prompt"])
        self.assertIn("Do NOT post, publish, send, reply, email, or DM", results[0]["prompt"])

    def test_dispatch_once_fails_closed_on_peer_http_network_and_json_errors(self):
        for exc in (
            urllib.error.HTTPError("url", 500, "boom", {}, io.BytesIO(b"")),
            urllib.error.URLError("connection refused"),
            json.JSONDecodeError("bad json", "{", 1),
            ad.DispatcherError("peer graph down"),
        ):
            with self.subTest(exc=type(exc).__name__):
                class FailingPeerClient(FakeClient):
                    def suggest_peers(self, channel_number, limit=5, include_cross_hub=True):
                        raise exc

                client = FailingPeerClient({110: early_bird()}, {110: idle_status()})
                results = ad.dispatch_once(client, [110], now_ms=NOW, local_hour=10, pause_sec=0)
                self.assertEqual(results[0]["action"], "enqueued")
                self.assertNotIn("suggestedPeers", results[0])
                self.assertIn("Do NOT post, publish, send, reply, email, or DM", results[0]["prompt"])


if __name__ == "__main__":
    unittest.main()
