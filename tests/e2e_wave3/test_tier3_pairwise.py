"""Tier 3 — Cross-Feature Pairwise Combination E2E Tests (T3-01..T3-10).

Pure Python 3.14 stdlib unittest suite exercising pairwise interactions across
Wave 3 features R1.1-R1.8 via dual-mode `E2EContext` (`harness` and `live`).
"""

from __future__ import annotations

import json
import os
import ssl
import sys
import unittest
from pathlib import Path

_E2E_DIR = str(Path(__file__).resolve().parent)
if _E2E_DIR not in sys.path:
    sys.path.insert(0, _E2E_DIR)

import harness as h  # noqa: E402

_SCRIPTS_DIR = str(h.REPO_ROOT / "scripts")
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

import autonomy_dispatcher  # noqa: E402


class TestTier3Pairwise(unittest.TestCase):
    """10 pairwise cross-feature E2E combination tests (T3-01..T3-10)."""

    # T3-01: R1.1 Live LLM + R1.8 Telemetry & Overview
    def test_t3_01_live_llm_and_telemetry_overview(self) -> None:
        with h.E2EContext(start_llm=True) as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                ov = ctx.get("/admin-api/overview")
                self.assertEqual(ov.status, 200)
                ctx.assert_admin_headers(ov)
                tel = ctx.get("/admin-api/llm/telemetry?days=1")
                self.assertEqual(tel.status, 200)
                ctx.assert_admin_headers(tel)
                ctx.require_safe_mutations(self)
                return

            assert ctx.llm is not None
            llm_key = "e2e-llm-secret-t301"
            shim_dir = ctx.temp_dir / "bin"
            trace_file = ctx.temp_dir / "docker_trace.json"
            h.make_fake_docker_shim(shim_dir, mode="exec_task_runner", trace_file=trace_file)
            ws_dir = ctx.temp_dir / "computers"

            # Enqueue job 1 (normal LLM run)
            r1 = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Summarize local coffee notes", "mode": "task"},
            )
            self.assertEqual(r1.status, 200)
            ctx.assert_admin_headers(r1)

            cli1 = h.run_python_script(
                "scripts/computer_orchestrator.py",
                [
                    "--once",
                    "--ch",
                    "110",
                    "--base-url",
                    ctx.base_url,
                    "--token-file",
                    str(ctx.token_file),
                    "--base-dir",
                    str(ws_dir),
                ],
                env={
                    "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                    "AITOWN_LLM_API_KEY": llm_key,
                    "AITOWN_LLM_MODEL": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
                },
                path_prepend=shim_dir,
            )
            self.assertEqual(cli1.returncode, 0, cli1.stderr)
            h.assert_no_secrets_leaked(cli1.stdout + cli1.stderr, [ctx.admin_token, llm_key])
            out1 = json.loads(cli1.stdout)
            self.assertTrue(out1["ok"])
            self.assertEqual(out1["ack"]["status"], "completed")

            # Verify MockLlmServer saw Bearer auth and chat/completions call
            post_reqs = [req for req in ctx.llm.requests if req["method"] == "POST"]
            self.assertGreaterEqual(len(post_reqs), 1)
            self.assertEqual(post_reqs[0]["headers"].get("Authorization"), f"Bearer {llm_key}")

            # Record primary worker telemetry
            t1 = ctx.post(
                "/admin-api/llm/telemetry",
                {
                    "source": "computer_worker",
                    "tier": "bridge",
                    "model": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
                    "latencyMs": max(1, int(cli1.duration_sec * 1000)),
                    "fallbackUsed": False,
                    "ok": True,
                    "channelNumber": 110,
                },
            )
            self.assertEqual(t1.status, 200)

            # Run 2: Primary fails once (503) -> fallback succeeds on second attempt
            ctx.llm.set_fail_mode("fail_once_then_ok", reply_content='{"draftText":"quiet morning espresso"}')
            r2 = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Draft morning coffee note", "mode": "task"},
            )
            self.assertEqual(r2.status, 200)
            cli_fail = h.run_python_script(
                "scripts/computer_orchestrator.py",
                [
                    "--once",
                    "--ch",
                    "110",
                    "--base-url",
                    ctx.base_url,
                    "--token-file",
                    str(ctx.token_file),
                    "--base-dir",
                    str(ws_dir),
                ],
                env={
                    "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                    "AITOWN_LLM_API_KEY": llm_key,
                    "AITOWN_LLM_MODEL": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
                },
                path_prepend=shim_dir,
            )
            self.assertEqual(cli_fail.returncode, 1)

            # Fallback/retry attempt succeeds against the same MockLlmServer (RadixArk/Qwen3.8-Flash-Next-NVFP4 ONLY; ds4-server is parked)
            r3 = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Draft morning coffee note (retry)", "mode": "task"},
            )
            self.assertEqual(r3.status, 200)
            cli_fb = h.run_python_script(
                "scripts/computer_orchestrator.py",
                [
                    "--once",
                    "--ch",
                    "110",
                    "--base-url",
                    ctx.base_url,
                    "--token-file",
                    str(ctx.token_file),
                    "--base-dir",
                    str(ws_dir),
                ],
                env={
                    "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                    "AITOWN_LLM_API_KEY": llm_key,
                    "AITOWN_LLM_MODEL": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
                },
                path_prepend=shim_dir,
            )
            self.assertEqual(cli_fb.returncode, 0, cli_fb.stderr)

            # Verify Wave 3 X-Spark-Priority: batch header when Wave 3 LLM wiring is present
            orch_src = (h.REPO_ROOT / "scripts" / "computer_orchestrator.py").read_text(encoding="utf-8")
            if ctx.strict_repo or "X-Spark-Priority" in orch_src:
                self.assertIn("X-Spark-Priority", orch_src)
                self.assertEqual(
                    post_reqs[-1]["headers"].get("X-Spark-Priority"),
                    "batch",
                )

            t2 = ctx.post(
                "/admin-api/llm/telemetry",
                {
                    "source": "computer_worker",
                    "tier": "hero",
                    "model": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
                    "latencyMs": max(1, int(cli_fb.duration_sec * 1000)),
                    "fallbackUsed": True,
                    "ok": True,
                    "channelNumber": 110,
                },
            )
            self.assertEqual(t2.status, 200)

            tel = ctx.get("/admin-api/llm/telemetry?days=1")
            self.assertEqual(tel.status, 200)
            ctx.assert_admin_headers(tel)
            self.assertGreaterEqual(tel.json_data["totalCalls"], 2)
            self.assertEqual(tel.json_data["fallbackCount"], 1)
            self.assertGreater(tel.json_data["fallbackRate"], 0.0)
            self.assertIn("computer_worker", tel.json_data["bySource"])

            ov = ctx.get("/admin-api/overview")
            self.assertEqual(ov.status, 200)
            ctx.assert_admin_headers(ov)
            self.assertGreaterEqual(ov.json_data["computers"]["completedJobs"], 2)
            self.assertGreaterEqual(ov.json_data["computers"]["failedJobs"], 1)
            self.assertGreaterEqual(ov.json_data["llmTelemetry"]["totalCalls"], 2)
            self.assertEqual(ov.json_data["llmTelemetry"]["fallbackCount"], 1)

    # T3-02: R1.2 Mind Sync + R1.7 Cohort Onboarding & 0600 Proxy Isolation
    def test_t3_02_mind_sync_and_cohort_proxy_isolation(self) -> None:
        with h.E2EContext(start_llm=True) as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                st = ctx.get("/admin-api/cohort/status")
                self.assertEqual(st.status, 200)
                ctx.assert_admin_headers(st)
                ctx.require_safe_mutations(self)
                return

            assert ctx.llm is not None
            proxy_secret = "proxyPassSecret110"
            proxy_url = f"socks5://puser:{proxy_secret}@10.20.0.5:1080"
            proxy_map_path = h.make_secret_file(
                ctx.temp_dir,
                "proxy-map.json",
                json.dumps({"110": proxy_url, "ch0110": proxy_url}),
                mode=0o600,
            )
            bad_mode_path = h.make_secret_file(
                ctx.temp_dir,
                "bad-token",
                ctx.admin_token + "\n",
                mode=0o644,
            )
            with self.assertRaises(PermissionError):
                h.load_admin_token(token_file=bad_mode_path)

            # Onboard CH 110 via cohort API (and cohort_onboard.py if present)
            pre = ctx.get("/admin-api/cohort/status")
            self.assertEqual(pre.status, 200)
            onb = ctx.post("/admin-api/cohort/onboard", {"channels": [110], "dryRun": False})
            self.assertEqual(onb.status, 200)
            self.assertEqual(onb.json_data["provisioned"], 1)

            if ctx.has_wave3_artifact("cohort_onboard"):
                cli_onb = h.run_python_script(
                    "scripts/cohort_onboard.py",
                    ["--channels", "110", "--base-url", ctx.base_url, "--token-file", str(ctx.token_file)],
                )
                self.assertEqual(cli_onb.returncode, 0, cli_onb.stderr)

            # Enqueue job, verify identitySeed & vault secret isolation on claim
            run_res = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Check local errands and memory", "mode": "task"},
            )
            self.assertEqual(run_res.status, 200)

            claim_res = ctx.post("/admin-api/computer/claim", {"workerId": "t302-worker", "channelNumber": 110})
            self.assertEqual(claim_res.status, 200)
            job = claim_res.json_data["job"]
            seed = job["identitySeed"]
            self.assertEqual(seed["channelNumber"], 110)
            self.assertEqual(seed["chId"], "ch0110")
            for k in ("name", "hubSlug", "role", "personaMarkdown", "voiceProfile", "recentMemories", "relationships", "currentGoal"):
                self.assertIn(k, seed)
            h.assert_no_secrets_leaked(
                seed,
                ["vault-pw-110-secret", "vault-app-pw-110-secret", "JBSWY3DPEHPK3P110", "890126000000000110", "proxypass110"],
            )

            # Complete job with PII-containing memoryWritebacks -> scrubbed in geoMemories
            comp_res = ctx.post(
                "/admin-api/computer/complete",
                {
                    "channelNumber": 110,
                    "jobId": job["jobId"],
                    "exitCode": 0,
                    "output": '{"ok": true}',
                    "memoryWritebacks": [
                        {
                            "kind": "observation",
                            "text": "Chatted with Alice alice@gmail.com (919-555-0199) about https://secret.example/x code 8901260000123456789 at Amelie's",
                            "importance": 7,
                            "placeName": "Amelie's French Bakery",
                        }
                    ],
                },
            )
            self.assertEqual(comp_res.status, 200)
            self.assertEqual(comp_res.json_data["memoriesWritten"], 1)

            mems = ctx.get("/admin-api/memories?ch=110")
            self.assertEqual(mems.status, 200)
            self.assertEqual(len(mems.json_data["items"]), 1)
            mem_text = mems.json_data["items"][0]["text"]
            self.assertIn("[email]", mem_text)
            self.assertIn("[phone]", mem_text)
            self.assertIn("[link]", mem_text)
            self.assertIn("[code]", mem_text)
            self.assertNotIn("alice@gmail.com", mem_text)
            self.assertNotIn("919-555-0199", mem_text)

            # Execute computer_orchestrator.py with 0600 env-file proxy injection & verify cleanup
            r2 = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Run proxied check", "mode": "task"},
            )
            self.assertEqual(r2.status, 200)
            shim_dir = ctx.temp_dir / "bin"
            trace_file = ctx.temp_dir / "docker_trace.json"
            h.make_fake_docker_shim(shim_dir, mode="exec_task_runner", trace_file=trace_file)
            ws_dir = ctx.temp_dir / "computers"

            orch_env = {
                "AITOWN_PROXY_MAP_FILE": str(proxy_map_path),
                "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                "AITOWN_LLM_API_KEY": "llm-k-t302",
                "AITOWN_LLM_MODEL": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
                "NO_PROXY": "127.0.0.1,localhost,::1",
            }
            if not ctx.has_wave3_artifact("computer_orchestrator_proxy_map"):
                orch_env["HTTP_PROXY"] = proxy_url
                orch_env["HTTPS_PROXY"] = proxy_url

            cli = h.run_python_script(
                "scripts/computer_orchestrator.py",
                [
                    "--once",
                    "--ch",
                    "110",
                    "--base-url",
                    ctx.base_url,
                    "--token-file",
                    str(ctx.token_file),
                    "--base-dir",
                    str(ws_dir),
                ],
                env=orch_env,
                path_prepend=shim_dir,
            )
            self.assertEqual(cli.returncode, 0, cli.stderr)
            h.assert_no_secrets_leaked(cli.stdout + cli.stderr, [proxy_secret, ctx.admin_token, "llm-k-t302"])
            trace = json.loads(trace_file.read_text(encoding="utf-8"))
            self.assertEqual(trace["env_file_mode"], "0o600")
            self.assertIn("HTTP_PROXY", trace["env_file_keys"])
            self.assertIn("HTTPS_PROXY", trace["env_file_keys"])
            # When Wave 3 NO_PROXY bypass for LLM host is present (or strict_repo), verify LLM host is excluded from proxy
            orch_src = (h.REPO_ROOT / "scripts" / "computer_orchestrator.py").read_text(encoding="utf-8")
            if ctx.strict_repo or "AITOWN_LLM_BASE_URL" in orch_src.split("NO_PROXY")[1] if "NO_PROXY" in orch_src else False:
                no_proxy_val = trace["env_vars"].get("NO_PROXY", "")
                self.assertIn("127.0.0.1", no_proxy_val)
            h.assert_no_secrets_leaked(" ".join(trace["argv"]), [proxy_secret, "llm-k-t302"])
            self.assertFalse(Path(trace["env_file_path"]).exists(), "--env-file must be unlinked after run")

    # T3-03: R1.3 Grounded Presence + R1.4 Carolinas Local Feeds (through aitown-serve.mjs proxy)
    def test_t3_03_carolinas_feeds_and_grounded_presence(self) -> None:
        with h.E2EContext(start_feeds=True, start_proxy=True) as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                f = ctx.get("/admin-api/feeds?hub=ballantyne&limit=10")
                self.assertEqual(f.status, 200)
                ctx.assert_admin_headers(f)
                d = ctx.get("/admin-api/presence/drafts?limit=10")
                self.assertEqual(d.status, 200)
                ctx.assert_admin_headers(d)
                ctx.require_safe_mutations(self)
                return

            assert ctx.convex is not None
            sync_res = ctx.post("/admin-api/feeds/sync", {})
            self.assertEqual(sync_res.status, 200)
            ctx.assert_admin_headers(sync_res)
            self.assertGreaterEqual(sync_res.json_data["syncedCount"], 3)

            feeds_res = ctx.get("/admin-api/feeds?hub=ballantyne&limit=20")
            self.assertEqual(feeds_res.status, 200)
            ctx.assert_admin_headers(feeds_res)
            sources = {item["source"] for item in feeds_res.json_data["items"]}
            self.assertIn("nws", sources)
            self.assertIn("ncdot", sources)
            self.assertGreaterEqual(len(feeds_res.json_data["townEvents"]), 1)

            ctx.convex.seed_visit(
                channel_number=110,
                visit_id="visit-t303-1",
                place_key="not-just-coffee-ballantyne",
                place_name="Not Just Coffee",
                category="cafe",
                dwell_minutes=30,
                activity_detail="Grabbed an iced oat latte before the storm rolled through",
                draft_text="grabbed an iced oat latte at not just coffee before the thunder hit ballantyne",
            )
            ext_res = ctx.post("/admin-api/presence/extract", {"ch": 110})
            self.assertEqual(ext_res.status, 200)
            self.assertEqual(ext_res.json_data["extractedCount"], 1)
            draft = ext_res.json_data["created"][0]
            self.assertEqual(draft["operatorStatus"], "pending")
            self.assertTrue(draft["passed"])

            app_res = ctx.post(
                "/admin-api/presence/drafts/approve",
                {
                    "draftId": draft["draftId"],
                    "editedText": "iced oat latte at not just coffee right before the thunder hit ballantyne",
                    "reviewedBy": "op-t303",
                },
            )
            self.assertEqual(app_res.status, 200)
            ctx.assert_admin_headers(app_res)

            list_res = ctx.get("/admin-api/presence/drafts?ch=110&decision=approve_draft")
            self.assertEqual(list_res.status, 200)
            self.assertEqual(list_res.json_data[0]["operatorStatus"], "approved")
            self.assertEqual(list_res.json_data[0]["sourceVisitId"], "visit-t303-1")
            self.assertIn("thunder hit ballantyne", list_res.json_data[0]["editedText"])

    # T3-04: R1.5 Inbound Mirror & 1-Click Reply + R1.6 Peer Email Graph
    def test_t3_04_peer_graph_and_inbound_mirror_threaded_reply(self) -> None:
        with h.E2EContext() as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                peers = ctx.get("/admin-api/comms/peers?ch=110&limit=5")
                self.assertEqual(peers.status, 200)
                ctx.assert_admin_headers(peers)
                for p in peers.json_data.get("peers", []):
                    h.assert_internal_aitown_email(p["email"])
                ctx.require_safe_mutations(self)
                return

            peers_res = ctx.get("/admin-api/comms/peers?ch=110&limit=5")
            self.assertEqual(peers_res.status, 200)
            peers = peers_res.json_data["peers"]
            self.assertGreaterEqual(len(peers), 2)
            for p in peers:
                h.assert_internal_aitown_email(p["email"])
            # Same-hub high-affinity neighbor CH 111 ranks above cross-hub CH 442
            self.assertEqual(peers[0]["channelNumber"], 111)
            target_ch = 442
            target_email = h.assert_internal_aitown_email("ch0442@aitown.tv")

            # Enqueue peer email from CH 110 -> CH 442 and send via stalwart_outbox_daemon.py
            enq = ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 110,
                    "toAddress": target_email,
                    "subject": "South End transit detour",
                    "body": "Heads up, saw utility work near the light rail crossing.",
                },
            )
            self.assertEqual(enq.status, 200)

            capture_file = ctx.temp_dir / "send_capture.json"
            shim = h.make_fake_stalwart_send_shim(ctx.temp_dir / "shims", behavior="ok", capture_file=capture_file)
            daemon_res = h.run_python_script(
                "scripts/stalwart_outbox_daemon.py",
                [
                    "--once",
                    "--base-url",
                    ctx.base_url,
                    "--token-file",
                    str(ctx.token_file),
                    "--send-script",
                    str(shim),
                ],
            )
            self.assertEqual(daemon_res.returncode, 0, daemon_res.stderr)
            sent_payload = json.loads(capture_file.read_text(encoding="utf-8"))
            self.assertEqual(sent_payload["toAddress"], target_email)

            # Inbound delivery at CH 442 with senderAuthenticated: True
            ext_msg_id = "<t304-thread-001@aitown.tv>"
            inb = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channelNumber": target_ch,
                    "toAddress": target_email,
                    "fromAddress": "ch0110@aitown.tv",
                    "subject": "South End transit detour",
                    "body": "Heads up, saw utility work near the light rail crossing.",
                    "externalId": ext_msg_id,
                    "senderAuthenticated": True,
                },
            )
            self.assertEqual(inb.status, 200)
            comm = inb.json_data["comm"]
            self.assertTrue(comm["senderAuthenticated"])

            # Mirror pending -> ack -> verify idempotency
            pend1 = ctx.get(f"/admin-api/comms/stalwart/mirror/pending?ch={target_ch}")
            self.assertEqual(pend1.status, 200)
            self.assertEqual(pend1.json_data["count"], 1)
            self.assertTrue(pend1.json_data["items"][0]["senderAuthenticated"])

            ack1 = ctx.post(
                "/admin-api/comms/stalwart/mirror/ack",
                {"commId": comm["commId"], "imapUid": 101, "mailbox": "INBOX"},
            )
            self.assertEqual(ack1.status, 200)
            self.assertFalse(ack1.json_data["alreadyMirrored"])

            ack2 = ctx.post(
                "/admin-api/comms/stalwart/mirror/ack",
                {"commId": comm["commId"], "imapUid": 101, "mailbox": "INBOX"},
            )
            self.assertEqual(ack2.status, 200)
            self.assertTrue(ack2.json_data["alreadyMirrored"])

            pend2 = ctx.get(f"/admin-api/comms/stalwart/mirror/pending?ch={target_ch}")
            self.assertEqual(pend2.json_data["count"], 0)

            # 1-click threaded reply from CH 442 -> CH 110
            reply = ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": target_ch,
                    "toAddress": "ch0110@aitown.tv",
                    "subject": "Re: South End transit detour",
                    "body": "Thanks Maya, taking the greenway route instead.",
                    "replyToCommId": comm["commId"],
                    "inReplyTo": ext_msg_id,
                    "references": ext_msg_id,
                },
            )
            self.assertEqual(reply.status, 200)
            obx = ctx.get(f"/admin-api/comms/stalwart/outbox?ch={target_ch}")
            self.assertEqual(obx.status, 200)
            item = obx.json_data["items"][0]
            self.assertEqual(item["replyToCommId"], comm["commId"])
            self.assertEqual(item["inReplyTo"], ext_msg_id)
            self.assertEqual(item["references"], ext_msg_id)

            hist = ctx.get(f"/admin-api/comms/history?ch={target_ch}")
            self.assertEqual(hist.status, 200)
            self.assertTrue(any(m.get("replyToCommId") == comm["commId"] for m in hist.json_data["items"]))

    # T3-05: R1.5 Inbound/Outbox Bounce Brake + R1.8 Overview & Alerts
    def test_t3_05_inbound_bounce_brake_and_overview_alerts(self) -> None:
        with h.E2EContext() as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                ov = ctx.get("/admin-api/overview")
                self.assertEqual(ov.status, 200)
                self.assertIn("stalwart", ov.json_data)
                self.assertIn("alerts", ov.json_data)
                ctx.require_safe_mutations(self)
                return

            # Ingest un-mirrored inbound mail
            inb = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0110@aitown.tv",
                    "fromAddress": "ch0442@aitown.tv",
                    "subject": "Checking in",
                    "body": "Are you around Ballantyne later?",
                    "externalId": "<t305-inb-1@aitown.tv>",
                    "senderAuthenticated": True,
                },
            )
            self.assertEqual(inb.status, 200)

            shim_ok = h.make_fake_stalwart_send_shim(ctx.temp_dir / "shims_ok", behavior="ok")
            shim_bounce = h.make_fake_stalwart_send_shim(ctx.temp_dir / "shims_bounce", behavior="hard_bounce")

            # Send 9 ok + 1 hard bounce (10% >= 3% over minSampleSize 10 -> trips brake)
            for idx in range(10):
                enq = ctx.post(
                    "/admin-api/comms/stalwart/enqueue",
                    {
                        "channelNumber": 110,
                        "toAddress": "ch0442@aitown.tv",
                        "subject": f"Update {idx}",
                        "body": f"Internal message {idx}",
                    },
                )
                self.assertEqual(enq.status, 200)
                shim = shim_bounce if idx == 9 else shim_ok
                d_res = h.run_python_script(
                    "scripts/stalwart_outbox_daemon.py",
                    ["--once", "--base-url", ctx.base_url, "--token-file", str(ctx.token_file), "--send-script", str(shim)],
                )
                self.assertEqual(d_res.returncode, 0, d_res.stderr)

            # Enqueue 1-click reply while brake is tripped
            ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0442@aitown.tv",
                    "subject": "Re: Checking in",
                    "body": "Queued behind brake",
                    "replyToCommId": inb.json_data["comm"]["commId"],
                },
            )

            ov = ctx.get("/admin-api/overview")
            self.assertEqual(ov.status, 200)
            st = ov.json_data["stalwart"]
            self.assertTrue(st["tripped"])
            self.assertGreaterEqual(st["mirrorPendingCount"], 1)
            self.assertGreaterEqual(st["queued"], 1)
            self.assertEqual(st["bounced"], 1)
            self.assertGreaterEqual(ov.json_data["alerts"]["openCount"], 1)
            self.assertGreaterEqual(ov.json_data["alerts"]["highSeverityCount"], 1)

            # Daemon must refuse to claim/send while brake is tripped
            blocked = h.run_python_script(
                "scripts/stalwart_outbox_daemon.py",
                ["--once", "--base-url", ctx.base_url, "--token-file", str(ctx.token_file), "--send-script", str(shim_ok)],
            )
            self.assertEqual(blocked.returncode, 0)
            self.assertTrue(json.loads(blocked.stdout)["tripped"])

    # T3-06: R1.3 Grounded Presence + R1.8 Overview KPI Counts
    def test_t3_06_grounded_presence_counts_and_overview(self) -> None:
        with h.E2EContext() as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                ov = ctx.get("/admin-api/overview")
                self.assertEqual(ov.status, 200)
                self.assertIn("groundedPresence", ov.json_data)
                ctx.require_safe_mutations(self)
                return

            assert ctx.convex is not None
            visits = [
                (110, "v-306-1", "place-alpha", "Alpha Roasters", "enjoyed single origin pourover at alpha roasters this morning"),
                (442, "v-306-2", "place-beta", "Beta Kitchen", "picked up spicy chickpea bowl from beta kitchen after noon"),
                (500, "v-306-3", "place-gamma", "Gamma Trails", "hiked the ridge overlook path near gamma trails before dusk"),
            ]
            for ch, vid, pkey, pname, dtxt in visits:
                ctx.convex.seed_visit(
                    channel_number=ch,
                    visit_id=vid,
                    place_key=pkey,
                    place_name=pname,
                    category="cafe" if ch != 500 else "park",
                    dwell_minutes=50,
                    activity_detail=dtxt,
                    draft_text=dtxt,
                )

            ext = ctx.post("/admin-api/presence/extract", {"limit": 10})
            self.assertEqual(ext.status, 200)
            self.assertEqual(ext.json_data["extractedCount"], 3)
            created = ext.json_data["created"]

            self.assertEqual(
                ctx.post("/admin-api/presence/drafts/approve", {"draftId": created[0]["draftId"]}).status,
                200,
            )
            self.assertEqual(
                ctx.post(
                    "/admin-api/presence/drafts/reject",
                    {"draftId": created[1]["draftId"], "reviewNote": "skip for now"},
                ).status,
                200,
            )

            ov = ctx.get("/admin-api/overview")
            self.assertEqual(ov.status, 200)
            gp = ov.json_data["groundedPresence"]
            self.assertEqual(gp["totalDrafts"], 3)
            self.assertEqual(gp["approved"], 1)
            self.assertEqual(gp["rejected"], 1)
            self.assertEqual(gp["pending"], 1)

    # T3-07: R1.2 Mind Sync Writeback + R1.3 Grounded Presence
    def test_t3_07_mind_sync_writeback_and_grounded_presence(self) -> None:
        with h.E2EContext(start_llm=True) as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                d = ctx.get("/admin-api/presence/drafts?limit=5")
                self.assertEqual(d.status, 200)
                ctx.require_safe_mutations(self)
                return

            assert ctx.convex is not None
            ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Reflect on neighborhood bakery visit", "mode": "task"},
            )
            claim1 = ctx.post("/admin-api/computer/claim", {"workerId": "w-307", "channelNumber": 110})
            self.assertEqual(claim1.status, 200)
            job1 = claim1.json_data["job"]

            comp1 = ctx.post(
                "/admin-api/computer/complete",
                {
                    "channelNumber": 110,
                    "jobId": job1["jobId"],
                    "exitCode": 0,
                    "output": '{"draftText": "tried pistachio croissant at amelie bakery"}',
                    "memoryWritebacks": [
                        {
                            "kind": "observation",
                            "text": "Tried pistachio croissant at Amelie's French Bakery",
                            "importance": 8,
                            "placeName": "Amelie's French Bakery",
                        }
                    ],
                },
            )
            self.assertEqual(comp1.status, 200)
            self.assertEqual(comp1.json_data["memoriesWritten"], 1)

            # Subsequent claim sees memory writeback in identitySeed.recentMemories
            ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Check recent notes", "mode": "task"})
            claim2 = ctx.post("/admin-api/computer/claim", {"workerId": "w-307", "channelNumber": 110})
            self.assertEqual(claim2.status, 200)
            rec_mems = claim2.json_data["job"]["identitySeed"]["recentMemories"]
            self.assertTrue(any("Amelie's French Bakery" in m["text"] for m in rec_mems))

            # Seed locationHistory visit at the same real place and run extractor
            ctx.convex.seed_visit(
                channel_number=110,
                visit_id="visit-amelies-307",
                place_key="amelies-ballantyne",
                place_name="Amelie's French Bakery",
                category="cafe",
                dwell_minutes=25,
                activity_detail="Stopped in for a pistachio croissant and sketch notes",
                draft_text="stopped by amelie's french bakery for a pistachio croissant and quick sketches",
            )
            ext = ctx.post("/admin-api/presence/extract", {"ch": 110})
            self.assertEqual(ext.status, 200)
            self.assertEqual(ext.json_data["extractedCount"], 1)
            drafts = ctx.get("/admin-api/presence/drafts?ch=110").json_data
            self.assertEqual(drafts[0]["sourceVisitId"], "visit-amelies-307")
            self.assertEqual(drafts[0]["placeName"], "Amelie's French Bakery")

    # T3-08: R1.4 Carolinas Local Feeds + R1.6 Peer Email Graph in Autonomy Dispatcher
    def test_t3_08_feeds_and_peer_graph_autonomy_dispatch(self) -> None:
        with h.E2EContext(start_feeds=True) as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                f = ctx.get("/admin-api/feeds?hub=ballantyne&limit=10")
                p = ctx.get("/admin-api/comms/peers?ch=110&limit=5")
                self.assertEqual(f.status, 200)
                self.assertEqual(p.status, 200)
                ctx.require_safe_mutations(self)
                return

            sync = ctx.post("/admin-api/feeds/sync", {"sources": ["ncdot", "nws"]})
            self.assertEqual(sync.status, 200)

            feeds = ctx.get("/admin-api/feeds?hub=ballantyne&limit=10")
            self.assertEqual(feeds.status, 200)
            self.assertTrue(any("I-485" in item["title"] for item in feeds.json_data["items"]))

            peers = ctx.get("/admin-api/comms/peers?ch=110&limit=5")
            self.assertEqual(peers.status, 200)
            self.assertEqual(peers.json_data["peers"][0]["email"], "ch0111@aitown.tv")

            # Run real CLI (deterministic even outside active NY hours)
            cli = h.run_python_script(
                "scripts/autonomy_dispatcher.py",
                ["--once", "--channels", "110", "--base-url", ctx.base_url, "--token-file", str(ctx.token_file), "--json"],
            )
            self.assertEqual(cli.returncode, 0, cli.stderr)
            h.assert_no_secrets_leaked(cli.stdout + cli.stderr, [ctx.admin_token])

            # Also invoke dispatch_once deterministically at CH 110's activeHourStart
            prof = ctx.get("/admin-api/presence/profile?ch=110").json_data
            active_hour = int(prof["voice"]["activeHourStart"])
            client = autonomy_dispatcher.DispatcherClient(ctx.base_url, ctx.admin_token)
            decisions = autonomy_dispatcher.dispatch_once(
                client,
                [110],
                local_hour=active_hour,
                dry_run=False,
                pause_sec=0.0,
            )
            self.assertEqual(len(decisions), 1)
            self.assertEqual(decisions[0]["action"], "enqueued")
            self.assertIn("Do NOT post, publish, send, reply, email, or DM", decisions[0]["prompt"])

            jobs = ctx.get("/admin-api/computer/jobs?ch=110&status=queued").json_data["jobs"]
            self.assertGreaterEqual(len(jobs), 1)
            self.assertEqual(jobs[0]["mode"], "task")

    # T3-09: R1.7 Cohort Onboarding + TLS + Deliverability + R1.8 Overview
    def test_t3_09_cohort_deliverability_tls_and_overview(self) -> None:
        with h.E2EContext() as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                st = ctx.get("/admin-api/cohort/status")
                ov = ctx.get("/admin-api/overview")
                self.assertEqual(st.status, 200)
                self.assertEqual(ov.status, 200)
                ctx.require_safe_mutations(self)
                return

            pre_st = ctx.get("/admin-api/cohort/status").json_data
            onb = ctx.post("/admin-api/cohort/onboard", {"channels": [201, 202, 203], "hub": "ballantyne", "dryRun": False})
            self.assertEqual(onb.status, 200)
            self.assertEqual(onb.json_data["provisioned"], 3)

            post_st = ctx.get("/admin-api/cohort/status").json_data
            self.assertEqual(post_st["computersProvisioned"], pre_st["computersProvisioned"] + 3)

            rep = ctx.post(
                "/admin-api/email/deliverability/ingest",
                {
                    "reportType": "dmarc",
                    "reportId": "dmarc-t309-01",
                    "orgName": "aitown-mx",
                    "domain": "aitown.tv",
                    "totalMessages": 25,
                    "spfPassCount": 25,
                    "dkimPassCount": 25,
                    "dmarcAlignedCount": 25,
                    "tlsSuccessCount": 25,
                    "tlsFailureCount": 0,
                },
            )
            self.assertEqual(rep.status, 200)

            # Verify CA-required STARTTLS handshake against ephemeral bundle
            if h.openssl_available():
                bundle = h.generate_ephemeral_tls_bundle(ctx.temp_dir / "tls")
                with h.MockStartTlsSmtpServer(bundle.trusted_cert, bundle.trusted_key) as smtp:
                    import smtplib

                    ssl_ctx = ssl.create_default_context(cafile=str(bundle.ca_cert))
                    with smtplib.SMTP("127.0.0.1", smtp.port, timeout=5) as client:
                        client.starttls(context=ssl_ctx)
                        client.noop()

            ov = ctx.get("/admin-api/overview")
            self.assertEqual(ov.status, 200)
            self.assertGreaterEqual(ov.json_data["computers"]["provisioned"], 3)
            self.assertTrue(ov.json_data["deliverability"]["hasData"])
            self.assertEqual(ov.json_data["deliverability"]["healthGrade"], "healthy")
            self.assertEqual(ov.json_data["deliverability"]["tlsSuccessRate"], 1.0)

    # T3-10: R1.1 Live LLM Outage + R1.5 Fail-Closed Inbound Reply
    def test_t3_10_llm_outage_fails_closed_inbound_reply(self) -> None:
        with h.E2EContext(start_llm=True) as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                tel = ctx.get("/admin-api/llm/telemetry?days=1")
                obx = ctx.get("/admin-api/comms/stalwart/outbox?limit=10")
                self.assertEqual(tel.status, 200)
                self.assertEqual(obx.status, 200)
                ctx.require_safe_mutations(self)
                return

            assert ctx.llm is not None
            ctx.llm.set_fail_mode("http_503")

            inb = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0110@aitown.tv",
                    "fromAddress": "ch0442@aitown.tv",
                    "subject": "Need quick answer",
                    "body": "Are we still meeting at 4?",
                    "externalId": "<t310-msg-1@aitown.tv>",
                    "senderAuthenticated": False,
                    "autoDraftReply": True,
                },
            )
            self.assertEqual(inb.status, 200)
            self.assertEqual(inb.json_data["autoDraft"]["status"], "pending_approval")

            ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Draft private reply to ch0442", "mode": "task"},
            )
            shim_dir = ctx.temp_dir / "bin"
            h.make_fake_docker_shim(shim_dir, mode="exec_task_runner")
            cli = h.run_python_script(
                "scripts/computer_orchestrator.py",
                [
                    "--once",
                    "--ch",
                    "110",
                    "--base-url",
                    ctx.base_url,
                    "--token-file",
                    str(ctx.token_file),
                    "--base-dir",
                    str(ctx.temp_dir / "computers"),
                ],
                env={
                    "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                    "AITOWN_LLM_API_KEY": "k-t310",
                },
                path_prepend=shim_dir,
            )
            self.assertEqual(cli.returncode, 1)

            ctx.post(
                "/admin-api/llm/telemetry",
                {
                    "source": "computer_worker",
                    "tier": "bridge",
                    "model": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
                    "latencyMs": max(1, int(cli.duration_sec * 1000)),
                    "fallbackUsed": False,
                    "ok": False,
                    "errorKind": "http_503",
                    "channelNumber": 110,
                },
            )

            tel = ctx.get("/admin-api/llm/telemetry?days=1").json_data
            self.assertGreaterEqual(tel["errorCount"], 1)
            obx = ctx.get("/admin-api/comms/stalwart/outbox?ch=110").json_data
            self.assertEqual(len(obx["items"]), 0)
            hist = ctx.get("/admin-api/comms/history?ch=110").json_data
            outbound = [m for m in hist["items"] if m["direction"] == "outbound"]
            self.assertTrue(all(m["status"] == "pending_approval" for m in outbound))


if __name__ == "__main__":
    unittest.main()
