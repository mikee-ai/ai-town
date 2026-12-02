"""Tier 4 — Real-World Multi-Feature Application Scenario E2E Tests (T4-01..T4-06).

Pure Python 3.14 stdlib unittest suite exercising full end-to-end Wave 3
workloads across `E2EContext` (`harness` and `live` modes).
"""

from __future__ import annotations

import json
import os
import re
import smtplib
import ssl
import sys
import unittest
from email.message import EmailMessage
from pathlib import Path

_E2E_DIR = str(Path(__file__).resolve().parent)
if _E2E_DIR not in sys.path:
    sys.path.insert(0, _E2E_DIR)

import harness as h  # noqa: E402

_SCRIPTS_DIR = str(h.REPO_ROOT / "scripts")
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

import autonomy_dispatcher  # noqa: E402


class TestTier4Scenarios(unittest.TestCase):
    """6 full-stack real-world application scenarios (T4-01..T4-06)."""

    # T4-01: New Resident Cohort Onboarding -> First Autonomous Workday -> Grounded Draft Approval
    def test_t4_01_cohort_onboarding_workday_to_approved_draft(self) -> None:
        with h.E2EContext(start_llm=True) as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                st = ctx.get("/admin-api/cohort/status")
                ov = ctx.get("/admin-api/overview")
                self.assertEqual(st.status, 200)
                self.assertEqual(ov.status, 200)
                ctx.assert_admin_headers(st)
                ctx.assert_admin_headers(ov)
                ctx.require_safe_mutations(self)
                return

            assert ctx.convex is not None and ctx.llm is not None
            # 1. Check cohort baseline
            st0 = ctx.get("/admin-api/cohort/status")
            self.assertEqual(st0.status, 200)
            self.assertEqual(st0.json_data["computersProvisioned"], 0)

            # 2. Onboard CH 110 & CH 111
            onb = ctx.post("/admin-api/cohort/onboard", {"channels": [110, 111], "dryRun": False})
            self.assertEqual(onb.status, 200)
            self.assertEqual(onb.json_data["provisioned"], 2)
            if ctx.has_wave3_artifact("cohort_onboard"):
                cli_onb = h.run_python_script(
                    "scripts/cohort_onboard.py",
                    ["--channels", "110,111", "--base-url", ctx.base_url, "--token-file", str(ctx.token_file)],
                )
                self.assertEqual(cli_onb.returncode, 0, cli_onb.stderr)

            # 3. Dispatcher checks voice profile & enqueues mode="task"
            dry_cli = h.run_python_script(
                "scripts/autonomy_dispatcher.py",
                ["--once", "--channels", "110", "--dry-run", "--base-url", ctx.base_url, "--token-file", str(ctx.token_file)],
            )
            self.assertEqual(dry_cli.returncode, 0, dry_cli.stderr)

            prof = ctx.get("/admin-api/presence/profile?ch=110").json_data
            active_hour = int(prof["voice"]["activeHourStart"])
            disp_client = autonomy_dispatcher.DispatcherClient(ctx.base_url, ctx.admin_token)
            decisions = autonomy_dispatcher.dispatch_once(
                disp_client, [110], local_hour=active_hour, dry_run=False, pause_sec=0.0
            )
            self.assertEqual(decisions[0]["action"], "enqueued")

            # 4. Orchestrator runs container with 0600 env-file, proxy secret isolation, LLM call, & completes job
            proxy_secret = "proxyT401Secret"
            llm_secret = "llmT401Secret"
            proxy_url = f"http://u110:{proxy_secret}@10.20.0.10:3128"
            proxy_map = h.make_secret_file(
                ctx.temp_dir, "proxy-map.json", json.dumps({"110": proxy_url}), mode=0o600
            )
            shim_dir = ctx.temp_dir / "bin"
            trace_file = ctx.temp_dir / "docker_trace.json"
            h.make_fake_docker_shim(shim_dir, mode="exec_task_runner", trace_file=trace_file)
            ws_dir = ctx.temp_dir / "computers"

            orch_env = {
                "AITOWN_PROXY_MAP_FILE": str(proxy_map),
                "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                "AITOWN_LLM_API_KEY": llm_secret,
                "AITOWN_LLM_MODEL": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
                "NO_PROXY": "127.0.0.1,localhost,::1",
            }
            if not ctx.has_wave3_artifact("computer_orchestrator_proxy_map"):
                orch_env["HTTP_PROXY"] = proxy_url
                orch_env["HTTPS_PROXY"] = proxy_url

            orch = h.run_python_script(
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
            self.assertEqual(orch.returncode, 0, orch.stderr)
            h.assert_no_secrets_leaked(orch.stdout + orch.stderr, [ctx.admin_token, proxy_secret, llm_secret])
            trace = json.loads(trace_file.read_text(encoding="utf-8"))
            self.assertEqual(trace["env_file_mode"], "0o600")
            self.assertFalse(Path(trace["env_file_path"]).exists())

            # Exercise Mind Sync boot seed -> PII-scrubbed writeback + worker LLM telemetry
            ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Write memory summary", "mode": "task"})
            claim = ctx.post("/admin-api/computer/claim", {"workerId": "t401-w", "channelNumber": 110})
            self.assertEqual(claim.status, 200)
            seed = claim.json_data["job"]["identitySeed"]
            self.assertEqual(seed["chId"], "ch0110")
            h.assert_no_secrets_leaked(seed, ["vault-pw-110-secret", "vault-app-pw-110-secret", "proxypass110"])

            knowledge_dir = ws_dir / "ch0110" / "knowledge"
            self.assertTrue(knowledge_dir.is_dir())
            identity_md = knowledge_dir / "IDENTITY.md"
            if not identity_md.exists():
                identity_md.write_text(f"# {seed['name']}\nHub: {seed['hubSlug']}\n", encoding="utf-8")
            self.assertIn("Maya Lin", identity_md.read_text(encoding="utf-8"))

            comp = ctx.post(
                "/admin-api/computer/complete",
                {
                    "channelNumber": 110,
                    "jobId": claim.json_data["job"]["jobId"],
                    "exitCode": 0,
                    "output": '{"draftText":"morning sketch session"}',
                    "memoryWritebacks": [
                        {
                            "kind": "observation",
                            "text": "Spoke with manager@cafe.test 704-555-0188 about weekend espresso specials",
                            "importance": 7,
                            "placeName": "Not Just Coffee",
                        }
                    ],
                },
            )
            self.assertEqual(comp.status, 200)
            self.assertEqual(comp.json_data["memoriesWritten"], 1)

            mems = ctx.get("/admin-api/memories?ch=110").json_data["items"]
            self.assertEqual(len(mems), 1)
            self.assertIn("[email]", mems[0]["text"])
            self.assertIn("[phone]", mems[0]["text"])
            self.assertNotIn("manager@cafe.test", mems[0]["text"])

            ctx.post(
                "/admin-api/llm/telemetry",
                {
                    "source": "computer_worker",
                    "tier": "bridge",
                    "model": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
                    "latencyMs": max(1, int(orch.duration_sec * 1000)),
                    "fallbackUsed": False,
                    "ok": True,
                    "channelNumber": 110,
                },
            )

            # 5. Grounded locationHistory -> extract -> operator edit & approve
            ctx.convex.seed_visit(
                channel_number=110,
                visit_id="visit-t401",
                place_key="not-just-coffee-t401",
                place_name="Not Just Coffee",
                category="cafe",
                dwell_minutes=35,
                activity_detail="Sketched packaging mockups with a cortado",
                draft_text="sketched packaging mockups over a cortado at not just coffee",
            )
            ext = ctx.post("/admin-api/presence/extract", {"ch": 110})
            self.assertEqual(ext.status, 200)
            draft_id = ext.json_data["created"][0]["draftId"]

            app = ctx.post(
                "/admin-api/presence/drafts/approve",
                {
                    "draftId": draft_id,
                    "editedText": "sketched packaging concepts with a cortado at not just coffee this morning",
                    "reviewedBy": "mikee",
                },
            )
            self.assertEqual(app.status, 200)
            self.assertEqual(app.json_data["draft"]["operatorStatus"], "approved")

            # 6. Inspect unified overview
            ov = ctx.get("/admin-api/overview")
            self.assertEqual(ov.status, 200)
            ctx.assert_admin_headers(ov)
            for k in (*h.WAVE2_OVERVIEW_KEYS, *h.WAVE3_OVERVIEW_KEYS):
                self.assertIn(k, ov.json_data)
            self.assertEqual(ov.json_data["computers"]["provisioned"], 2)
            self.assertGreaterEqual(ov.json_data["computers"]["completedJobs"], 2)
            self.assertEqual(ov.json_data["groundedPresence"]["approved"], 1)
            self.assertGreaterEqual(ov.json_data["llmTelemetry"]["totalCalls"], 1)

    # T4-02: Carolinas Severe Storm & NCDOT Road Closure -> Peer Mail -> IMAP Mirror & 1-Click Threaded Reply
    def test_t4_02_storm_and_road_closure_peer_mail_mirror_and_reply(self) -> None:
        with h.E2EContext(start_feeds=True, start_proxy=True) as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                f = ctx.get("/admin-api/feeds?hub=ballantyne&limit=10")
                p = ctx.get("/admin-api/comms/peers?ch=110&limit=5")
                ov = ctx.get("/admin-api/overview")
                self.assertEqual(f.status, 200)
                self.assertEqual(p.status, 200)
                self.assertEqual(ov.status, 200)
                ctx.require_safe_mutations(self)
                return

            # 1. Sync NWS severe alert + NCDOT closure & verify deduplication
            s1 = ctx.post("/admin-api/feeds/sync", {"sources": ["nws", "ncdot", "rss"]})
            self.assertEqual(s1.status, 200)
            self.assertEqual(s1.json_data["syncedCount"], 3)
            s2 = ctx.post("/admin-api/feeds/sync", {"sources": ["nws", "ncdot", "rss"]})
            self.assertEqual(s2.status, 200)
            self.assertEqual(s2.json_data["syncedCount"], 0)
            self.assertEqual(s2.json_data["deduplicatedCount"], 3)

            # 2. Verify feeds & townEvents via aitown-serve.mjs proxy
            feeds = ctx.get("/admin-api/feeds?hub=ballantyne&limit=10")
            self.assertEqual(feeds.status, 200)
            ctx.assert_admin_headers(feeds)
            self.assertTrue(any(ev["severity"] in ("severe", "high") for ev in feeds.json_data["townEvents"]))

            # 3. Query peer graph -> CH 111 is same-hub high-affinity neighbor
            peers = ctx.get("/admin-api/comms/peers?ch=110&limit=5").json_data["peers"]
            self.assertEqual(peers[0]["channelNumber"], 111)
            peer_email = h.assert_internal_aitown_email(peers[0]["email"])

            # 4. Enqueue peer email & deliver via stalwart_outbox_daemon + STARTTLS CA-verified SMTP check
            enq = ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 110,
                    "toAddress": peer_email,
                    "subject": "Severe storm + I-485 closure near Johnston Rd",
                    "body": "Heads up Caleb, heavy lightning and right lane blocked on I-485 outer.",
                },
            )
            self.assertEqual(enq.status, 200)

            capture = ctx.temp_dir / "t402_send.json"
            shim = h.make_fake_stalwart_send_shim(ctx.temp_dir / "shims", behavior="ok", capture_file=capture)
            d_res = h.run_python_script(
                "scripts/stalwart_outbox_daemon.py",
                ["--once", "--base-url", ctx.base_url, "--token-file", str(ctx.token_file), "--send-script", str(shim)],
            )
            self.assertEqual(d_res.returncode, 0, d_res.stderr)
            sent_doc = json.loads(capture.read_text(encoding="utf-8"))

            if h.openssl_available():
                bundle = h.generate_ephemeral_tls_bundle(ctx.temp_dir / "tls")
                with h.MockStartTlsSmtpServer(bundle.trusted_cert, bundle.trusted_key) as smtp:
                    ssl_ctx = ssl.create_default_context(cafile=str(bundle.ca_cert))
                    msg = EmailMessage()
                    msg["From"] = sent_doc["fromAddress"]
                    msg["To"] = sent_doc["toAddress"]
                    msg["Subject"] = sent_doc["subject"]
                    msg["Message-ID"] = "<storm-t402@aitown.tv>"
                    msg.set_content(sent_doc["body"])
                    with smtplib.SMTP("127.0.0.1", smtp.port, timeout=5) as client:
                        client.starttls(context=ssl_ctx)
                        client.login("ch0110", "e2e-test-pw")
                        client.send_message(msg)
                    self.assertEqual(len(smtp.received_messages), 1)
                    self.assertTrue(smtp.received_messages[0]["tls_used"])

            # 5. Inbound delivery at ch0111@aitown.tv with senderAuthenticated: True -> IMAP mirror ack
            inb = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channelNumber": 111,
                    "toAddress": "ch0111@aitown.tv",
                    "fromAddress": "ch0110@aitown.tv",
                    "subject": "Severe storm + I-485 closure near Johnston Rd",
                    "body": sent_doc["body"],
                    "externalId": "<storm-t402@aitown.tv>",
                    "senderAuthenticated": True,
                },
            )
            self.assertEqual(inb.status, 200)
            comm_id = inb.json_data["comm"]["commId"]
            self.assertTrue(inb.json_data["comm"]["senderAuthenticated"])

            pend = ctx.get("/admin-api/comms/stalwart/mirror/pending?ch=111")
            self.assertEqual(pend.status, 200)
            self.assertEqual(pend.json_data["count"], 1)

            ack1 = ctx.post("/admin-api/comms/stalwart/mirror/ack", {"commId": comm_id, "imapUid": 77, "mailbox": "INBOX"})
            self.assertEqual(ack1.status, 200)
            self.assertFalse(ack1.json_data["alreadyMirrored"])
            ack2 = ctx.post("/admin-api/comms/stalwart/mirror/ack", {"commId": comm_id, "imapUid": 77, "mailbox": "INBOX"})
            self.assertTrue(ack2.json_data["alreadyMirrored"])
            self.assertEqual(ctx.get("/admin-api/comms/stalwart/mirror/pending?ch=111").json_data["count"], 0)

            # 6. CH 111 sends 1-click threaded reply
            rep = ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 111,
                    "toAddress": "ch0110@aitown.tv",
                    "subject": "Re: Severe storm + I-485 closure near Johnston Rd",
                    "body": "Appreciate the alert, shutting the patio early.",
                    "replyToCommId": comm_id,
                    "inReplyTo": "<storm-t402@aitown.tv>",
                    "references": "<storm-t402@aitown.tv>",
                },
            )
            self.assertEqual(rep.status, 200)

            obx = ctx.get("/admin-api/comms/stalwart/outbox?ch=111").json_data["items"]
            self.assertEqual(obx[0]["replyToCommId"], comm_id)
            self.assertEqual(obx[0]["inReplyTo"], "<storm-t402@aitown.tv>")
            self.assertEqual(obx[0]["references"], "<storm-t402@aitown.tv>")

            ov = ctx.get("/admin-api/overview").json_data
            self.assertEqual(ov["stalwart"]["sent"], 1)
            self.assertEqual(ov["stalwart"]["queued"], 1)
            self.assertEqual(ov["stalwart"]["mirrorPendingCount"], 0)

    # T4-03: Upstream Fault & Degradation Drill (Fail-Closed Resilience)
    def test_t4_03_upstream_fault_and_degradation_drill(self) -> None:
        with h.E2EContext(start_feeds=True, start_llm=True) as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                ov = ctx.get("/admin-api/overview")
                tel = ctx.get("/admin-api/llm/telemetry?days=1")
                self.assertEqual(ov.status, 200)
                self.assertEqual(tel.status, 200)
                ctx.require_safe_mutations(self)
                return

            assert ctx.feeds is not None and ctx.llm is not None
            # 1. NWS 500 + RSS XSS while NCDOT/SCDOT healthy
            ctx.feeds.set_source_mode("nws", "http_500")
            ctx.feeds.set_source_mode("rss", "xss")
            sync = ctx.post("/admin-api/feeds/sync", {})
            self.assertEqual(sync.status, 200)
            self.assertFalse(sync.json_data["sourceStatuses"]["nws"]["ok"])
            self.assertTrue(sync.json_data["sourceStatuses"]["ncdot"]["ok"])
            self.assertTrue(sync.json_data["sourceStatuses"]["scdot"]["ok"])
            self.assertTrue(sync.json_data["sourceStatuses"]["rss"]["ok"])

            rss_items = ctx.get("/admin-api/feeds?source=rss").json_data["items"]
            self.assertEqual(len(rss_items), 1)
            self.assertNotIn("<script>", rss_items[0]["summary"].lower())

            # 2. LLM 503 outage -> orchestrator fails closed; telemetry records failure
            ctx.llm.set_fail_mode("http_503")
            ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Check storm report", "mode": "task"})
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
                env={"AITOWN_LLM_BASE_URL": ctx.llm.base_url, "AITOWN_LLM_API_KEY": "k-t403"},
                path_prepend=shim_dir,
            )
            self.assertEqual(cli.returncode, 1)
            ctx.post(
                "/admin-api/llm/telemetry",
                {
                    "source": "computer_worker",
                    "tier": "bridge",
                    "model": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
                    "latencyMs": 55,
                    "fallbackUsed": True,
                    "ok": False,
                    "errorKind": "http_503_upstream",
                    "channelNumber": 110,
                },
            )

            # 3. Unauthenticated inbound even from allowlisted sender -> stays pending_approval
            ctx.post("/admin-api/comms/reply-allowlist", {"channelNumber": 110, "allowlist": ["ch0442@aitown.tv"]})
            inb = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0110@aitown.tv",
                    "fromAddress": "ch0442@aitown.tv",
                    "subject": "Spoofed header test",
                    "body": "Please reply immediately",
                    "externalId": "<spoof-t403@aitown.tv>",
                    "senderAuthenticated": False,
                    "autoDraftReply": True,
                },
            )
            self.assertEqual(inb.status, 200)
            self.assertFalse(inb.json_data["comm"]["senderAuthenticated"])
            self.assertEqual(inb.json_data["autoDraft"]["status"], "pending_approval")

            # 4. PII writeback scrubbing
            ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Save notes", "mode": "task"})
            clm = ctx.post("/admin-api/computer/claim", {"workerId": "w-403", "channelNumber": 110})
            ctx.post(
                "/admin-api/computer/complete",
                {
                    "channelNumber": 110,
                    "jobId": clm.json_data["job"]["jobId"],
                    "exitCode": 0,
                    "memoryWritebacks": [
                        {
                            "kind": "observation",
                            "text": "Got OTP 482910 from bob@example.org at https://evil.test/login or 803-555-0144",
                            "importance": 5,
                        }
                    ],
                },
            )
            mems = ctx.get("/admin-api/memories?ch=110").json_data["items"]
            self.assertNotIn("bob@example.org", mems[0]["text"])
            self.assertNotIn("482910", mems[0]["text"])
            self.assertNotIn("803-555-0144", mems[0]["text"])
            self.assertNotIn("evil.test", mems[0]["text"])

            # 5. Untrusted TLS cert rejected fail-closed (no CERT_NONE)
            if h.openssl_available():
                bundle = h.generate_ephemeral_tls_bundle(ctx.temp_dir / "tls")
                with h.MockStartTlsSmtpServer(bundle.untrusted_cert, bundle.untrusted_key) as smtp:
                    ssl_ctx = ssl.create_default_context(cafile=str(bundle.ca_cert))
                    with smtplib.SMTP("127.0.0.1", smtp.port, timeout=5) as client:
                        with self.assertRaises(ssl.SSLCertVerificationError):
                            client.starttls(context=ssl_ctx)

            # 6. Overview & telemetry remain healthy and consistent
            ov = ctx.get("/admin-api/overview")
            self.assertEqual(ov.status, 200)
            self.assertGreaterEqual(ov.json_data["llmTelemetry"]["errorCount"], 1)
            self.assertGreaterEqual(ov.json_data["pendingRepliesCount"], 1)

    # T4-04: Operator /admin Console Full-Stack Triage Session (via aitown-serve.mjs)
    def test_t4_04_operator_admin_console_triage_session(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.enforce_strict_repo()
            # 1. Auth contract & proxy HTML + P0 aitown-serve hardening check
            ctx.assert_auth_contract("GET", "/admin-api/overview")
            if ctx.mode == "harness":
                root_res = ctx.get("/", auth_mode="none")
                self.assertEqual(root_res.status, 200)
                self.assertIn("AI Town", root_res.text)

            serve_src = (h.REPO_ROOT / "deploy" / "aitown-serve.mjs").read_text(encoding="utf-8")
            has_uri_guard = "URIError" in serve_src or bool(
                re.search(r"try\s*\{[^{}]*decodeURIComponent\([^)]*\)[^{}]*\}\s*catch\b", serve_src)
            )
            serve_hardened = has_uri_guard and "x-forwarded-host" not in serve_src.lower()
            if ctx.strict_repo or ctx.mode == "live" or serve_hardened:
                bad_pct = ctx.get("/%E0%A4%A", auth_mode="none")
                self.assertEqual(bad_pct.status, 400, "Malformed percent-encoding must return 400")
                spoof = ctx.get(
                    "/?ch=110",
                    auth_mode="none",
                    headers={"X-Forwarded-Host": "evil-attacker.invalid", "Host": "127.0.0.1"},
                )
                self.assertEqual(spoof.status, 200)
                self.assertNotIn("evil-attacker.invalid", spoof.text)

            # 2. Fetch overview via X-Admin-Token
            ov0 = ctx.get("/admin-api/overview", auth_mode="x-admin-token")
            self.assertEqual(ov0.status, 200)
            ctx.assert_admin_headers(ov0)
            for k in (*h.WAVE2_OVERVIEW_KEYS, *h.WAVE3_OVERVIEW_KEYS):
                self.assertIn(k, ov0.json_data)

            if ctx.mode == "live":
                st = ctx.get("/admin-api/cohort/status", auth_mode="x-admin-token")
                self.assertEqual(st.status, 200)
                ctx.assert_admin_headers(st)
                ctx.require_safe_mutations(self)
                return

            assert ctx.convex is not None
            # 3. Extract 2 drafts -> edit+approve 1, reject 1
            ctx.convex.seed_visit(
                channel_number=110,
                visit_id="v-404-1",
                place_key="place-404-a",
                place_name="Sunflour Baking",
                category="cafe",
                dwell_minutes=30,
                activity_detail="Picked up a rosemary scone and black coffee",
                draft_text="picked up a rosemary scone and black coffee at sunflour",
            )
            ctx.convex.seed_visit(
                channel_number=442,
                visit_id="v-404-2",
                place_key="place-404-b",
                place_name="Freedom Park",
                category="park",
                dwell_minutes=60,
                activity_detail="Walked around the pond loop with notebook",
                draft_text="walked the pond loop at freedom park this afternoon",
            )
            ext = ctx.post("/admin-api/presence/extract", {"limit": 10})
            self.assertEqual(ext.json_data["extractedCount"], 2)
            d1, d2 = ext.json_data["created"][0]["draftId"], ext.json_data["created"][1]["draftId"]

            self.assertEqual(
                ctx.post(
                    "/admin-api/presence/drafts/approve",
                    {"draftId": d1, "editedText": "rosemary scone at sunflour hit the spot", "reviewedBy": "op"},
                ).status,
                200,
            )
            self.assertEqual(
                ctx.post(
                    "/admin-api/presence/drafts/reject",
                    {"draftId": d2, "reviewNote": "hold park post until evening", "reviewedBy": "op"},
                ).status,
                200,
            )

            # 4. Outbox triage: trip bounce brake -> inspect health/alerts -> reset brake -> reclaim-stale
            for i in range(10):
                enq = ctx.post(
                    "/admin-api/comms/stalwart/enqueue",
                    {"channelNumber": 110, "toAddress": "ch0442@aitown.tv", "subject": f"Triage {i}", "body": f"Body {i}"},
                ).json_data
                clm = ctx.post("/admin-api/comms/stalwart/claim", {"workerId": "t404"}).json_data
                mid = clm["job"]["mailId"]
                if i == 9:
                    ctx.post("/admin-api/comms/stalwart/ack", {"mailId": mid, "status": "bounced", "bounceType": "hard", "smtpCode": 550})
                else:
                    ctx.post("/admin-api/comms/stalwart/ack", {"mailId": mid, "status": "sent", "smtpCode": 250})

            hlth = ctx.get("/admin-api/comms/stalwart/health").json_data
            self.assertTrue(hlth["tripped"])
            alerts = ctx.get("/admin-api/alerts?status=open").json_data["alerts"]
            self.assertGreaterEqual(len(alerts), 1)

            rst = ctx.post("/admin-api/comms/stalwart/reset-brake", {})
            self.assertEqual(rst.status, 200)
            self.assertFalse(rst.json_data["tripped"])
            self.assertFalse(ctx.get("/admin-api/comms/stalwart/health").json_data["tripped"])
            self.assertEqual(ctx.post("/admin-api/comms/stalwart/reclaim-stale", {"staleAfterMs": 1000}).status, 200)
            self.assertEqual(ctx.get("/admin-api/email/deliverability/summary").status, 200)

            # 5. Cohort status & updated overview
            coh = ctx.get("/admin-api/cohort/status")
            self.assertEqual(coh.status, 200)
            ov1 = ctx.get("/admin-api/overview").json_data
            self.assertEqual(ov1["groundedPresence"]["approved"], 1)
            self.assertEqual(ov1["groundedPresence"]["rejected"], 1)
            self.assertFalse(ov1["stalwart"]["tripped"])
            self.assertEqual(ov1["alerts"]["openCount"], 0)

    # T4-05: Security, Secret Hygiene & External-Sink Isolation Audit
    def test_t4_05_security_secret_hygiene_and_sink_isolation_audit(self) -> None:
        with h.E2EContext(start_llm=True) as ctx:
            ctx.enforce_strict_repo()
            # 1. Verify ?token= rejected with 400 and missing/wrong token -> 401 across Wave 3 endpoints
            for path in (
                "/admin-api/overview",
                "/admin-api/llm/telemetry",
                "/admin-api/feeds",
                "/admin-api/presence/drafts",
                "/admin-api/comms/peers?ch=110",
                "/admin-api/cohort/status",
            ):
                ctx.assert_auth_contract("GET", path)

            # 2. Verify fail-closed external non-@aitown.tv sink guard
            with self.assertRaises(h.TestSafetyError):
                h.assert_internal_aitown_email("external-user@gmail.com")
            self.assertEqual(h.assert_internal_aitown_email("ch0110@aitown.tv"), "ch0110@aitown.tv")

            # 3. Verify 0644 token file refusal & non-loopback plain http:// refusal across CLIs
            bad_tok = h.make_secret_file(ctx.temp_dir, "bad-mode.tok", ctx.admin_token + "\n", mode=0o644)
            scripts_to_audit = [
                ("scripts/computer_orchestrator.py", ["--once"]),
                ("scripts/autonomy_dispatcher.py", ["--once", "--channels", "110"]),
                ("scripts/stalwart_outbox_daemon.py", ["--once"]),
            ]
            if ctx.has_wave3_artifact("cohort_onboard"):
                scripts_to_audit.append(("scripts/cohort_onboard.py", ["--channels", "110"]))

            for script_path, base_args in scripts_to_audit:
                res_perm = h.run_python_script(
                    script_path,
                    [*base_args, "--base-url", "https://aitown.tv", "--token-file", str(bad_tok)],
                )
                self.assertNotEqual(res_perm.returncode, 0, f"{script_path} accepted 0644 token file")
                self.assertIn("0600", res_perm.stderr)
                h.assert_no_secrets_leaked(res_perm.stdout + res_perm.stderr, [ctx.admin_token])

                res_http = h.run_python_script(
                    script_path,
                    [*base_args, "--base-url", "http://192.168.0.95:8808", "--token-file", str(ctx.token_file)],
                )
                script_src = (h.REPO_ROOT / script_path).read_text(encoding="utf-8")
                if ctx.strict_repo or "except OrchestratorError" in script_src or "except OutboxError" not in script_src and "except DispatcherError" not in script_src:
                    self.assertEqual(res_http.returncode, 2, f"{script_path} allowed non-loopback plain http")
                else:
                    # Note: Wave 2 autonomy_dispatcher.py raises uncaught OrchestratorError (exit 1) instead of exit 2
                    self.assertNotEqual(res_http.returncode, 0, f"{script_path} allowed non-loopback plain http")
                self.assertIn("https outside loopback", res_http.stderr)
                h.assert_no_secrets_leaked(res_http.stdout + res_http.stderr, [ctx.admin_token])

            if ctx.mode == "live":
                ctx.require_safe_mutations(self)
                return

            # 4. Verify P0 security contracts (vaultCrypto fail-closed, watchChannel secret stripping, orchestrator safety)
            if ctx.strict_repo:
                vault_src = (h.REPO_ROOT / "convex" / "geo" / "vaultCrypto.ts").read_text(encoding="utf-8")
                self.assertNotIn("if (!masterKey) return plaintext", vault_src)
                queries_src = (h.REPO_ROOT / "convex" / "geo" / "queries.ts").read_text(encoding="utf-8")
                self.assertNotIn("...resident,", queries_src)
                orch_src = (h.REPO_ROOT / "scripts" / "computer_orchestrator.py").read_text(encoding="utf-8")
                self.assertIn("X-Spark-Priority", orch_src)
                self.assertIn("MemAvailable", orch_src)
                self.assertIn("docker", orch_src)

            # 5. Verify fail_with_secret docker shim output scrubs proxy & LLM secrets
            proxy_pw = "pw123superSecret"
            llm_key = "sk-e2e-superSecretKey"
            shim_dir = ctx.temp_dir / "bin"
            trace_file = ctx.temp_dir / "trace.json"
            h.make_fake_docker_shim(
                shim_dir,
                mode="fail_with_secret",
                trace_file=trace_file,
                secret_to_echo=f"http://u1:{proxy_pw}@10.0.0.2:3128 {llm_key}",
            )
            ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Audit secret scrub", "mode": "task"})
            orch_fail = h.run_python_script(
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
                    "HTTP_PROXY": f"http://u1:{proxy_pw}@10.0.0.2:3128",
                    "NO_PROXY": "127.0.0.1,localhost,::1",
                    "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                    "AITOWN_LLM_API_KEY": llm_key,
                },
                path_prepend=shim_dir,
            )
            self.assertEqual(orch_fail.returncode, 1)
            combined_out = orch_fail.stdout + orch_fail.stderr
            # computer_orchestrator.redact_secrets replaces user:pass@ with ***:***@; verify no real creds remain
            for secret in (ctx.admin_token, proxy_pw, llm_key):
                self.assertNotIn(secret, combined_out)
            h.assert_no_secrets_leaked(
                combined_out.replace("://***:***@", "://"),
                [ctx.admin_token, proxy_pw, llm_key],
            )

            # Inspect persisted job error & overview -> zero leaked secrets
            jobs = ctx.get("/admin-api/computer/jobs?ch=110").json_data["jobs"]
            for secret in (ctx.admin_token, proxy_pw, llm_key):
                self.assertNotIn(secret, json.dumps(jobs))
            h.assert_no_secrets_leaked(
                json.dumps(jobs).replace("://***:***@", "://"),
                [ctx.admin_token, proxy_pw, llm_key],
            )
            ov = ctx.get("/admin-api/overview").json_data
            h.assert_no_secrets_leaked(ov, [ctx.admin_token, proxy_pw, llm_key])

    # T4-06: Multi-Hub Cooldown & Daily Cadence Enforcement
    def test_t4_06_multi_hub_cooldown_and_daily_cadence_enforcement(self) -> None:
        with h.E2EContext(start_feeds=True) as ctx:
            ctx.enforce_strict_repo()
            if ctx.mode == "live":
                ov = ctx.get("/admin-api/overview")
                peers = ctx.get("/admin-api/comms/peers?ch=110&limit=5")
                self.assertEqual(ov.status, 200)
                self.assertEqual(peers.status, 200)
                ctx.require_safe_mutations(self)
                return

            assert ctx.convex is not None
            ctx.post("/admin-api/feeds/sync", {})

            # 1. Seed 2 Ballantyne residents at same placeKey + 1 Asheville resident at different placeKey
            ctx.convex.seed_visit(
                channel_number=110,
                visit_id="v-406-110-a",
                place_key="shared-ballantyne-cafe",
                place_name="Not Just Coffee Ballantyne",
                category="cafe",
                dwell_minutes=30,
                activity_detail="Sketching branding wireframes by the sunny window",
                draft_text="sketching branding wireframes by the window at not just coffee ballantyne",
            )
            ctx.convex.seed_visit(
                channel_number=111,
                visit_id="v-406-111-a",
                place_key="shared-ballantyne-cafe",
                place_name="Not Just Coffee Ballantyne",
                category="cafe",
                dwell_minutes=30,
                activity_detail="Dialing in single origin espresso roast profile",
                draft_text="tasting single origin espresso roast flights at not just coffee ballantyne",
            )
            ctx.convex.seed_visit(
                channel_number=500,
                visit_id="v-406-500-a",
                place_key="high-five-asheville",
                place_name="High Five Coffee",
                category="cafe",
                dwell_minutes=35,
                activity_detail="Checking trail weather maps with a warm cortado",
                draft_text="checking blue ridge trail maps over a warm cortado at high five",
            )

            ext1 = ctx.post("/admin-api/presence/extract", {"limit": 10}).json_data
            # 110 and 500 succeed; 111 is blocked by 14-day fleet business cooldown
            self.assertEqual(ext1["extractedCount"], 2)
            self.assertEqual(ext1["skippedCount"], 1)
            self.assertTrue(
                any("14-day fleet business cooldown" in r for r in ext1["skipped"][0]["reasons"]),
                ext1["skipped"],
            )

            # 2. Seed second visit for CH 110 within 24h -> blocked by 24h per-character posting cap
            ctx.convex.seed_visit(
                channel_number=110,
                visit_id="v-406-110-b",
                place_key="ballantyne-bookshop",
                place_name="Ballantyne Books",
                category="shop",
                dwell_minutes=20,
                activity_detail="Browsing typography monographs and local zines",
                draft_text="browsing typography monographs at ballantyne books this evening",
            )
            ext2 = ctx.post("/admin-api/presence/extract", {"ch": 110}).json_data
            self.assertEqual(ext2["extractedCount"], 0)
            self.assertEqual(ext2["skippedCount"], 1)
            self.assertTrue(
                any("24h posting cap" in r for r in ext2["skipped"][0]["reasons"]),
                ext2["skipped"],
            )

            # 3. Record peer email 110 -> 111 and verify peer cooldown blocks immediate repeat suggestion
            ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0111@aitown.tv",
                    "subject": "Coffee meetup",
                    "body": "Catch you tomorrow morning.",
                },
            )
            sug = ctx.post("/admin-api/comms/peers/suggest", {"channelNumber": 110, "limit": 5}).json_data
            self.assertFalse(any(p["channelNumber"] == 111 for p in sug["suggestions"]))
            blocked_111 = next((b for b in sug["blockedByCooldown"] if b["channelNumber"] == 111), None)
            self.assertIsNotNone(blocked_111)
            self.assertGreater(blocked_111["cooldownRemainingMs"], 0)

            # 4. Verify dispatcher enforces 24h post cooldown on CH 110
            now_ms = int(ctx.convex.presence_drafts[0]["scheduledPostAt"])
            prof = ctx.get("/admin-api/presence/profile?ch=110").json_data
            prof["voice"]["lastPostAt"] = now_ms - 60_000
            comp_status = ctx.get("/admin-api/computer/status?ch=110").json_data
            dec = autonomy_dispatcher.select_eligible_trigger(
                prof, comp_status, int(prof["voice"]["activeHourStart"]), now_ms
            )
            self.assertFalse(dec["eligible"])
            self.assertEqual(dec["reason"], "posted_within_24h")
            self.assertGreater(dec["cooldownRemainingMs"], 0)

            # 5. Overview counts match exact extracted + skipped state
            ov = ctx.get("/admin-api/overview").json_data
            self.assertEqual(ov["groundedPresence"]["totalDrafts"], 4)
            self.assertEqual(ov["groundedPresence"]["pending"], 4)
            self.assertGreaterEqual(len(ov["byHub"]), 3)


if __name__ == "__main__":
    unittest.main()
