"""Tier 2 Boundary & Corner Case E2E Tests for AI Town (aitown.tv) Wave 3.

Covers 48 opaque-box boundary, negative, error-handling, and security tests
(T2-R1.1-01 through T2-R1.8-06; 6 per feature across R1.1-R1.8) using pure
Python stdlib unittest.
"""

from __future__ import annotations

import datetime
import email.utils
import importlib.util
import json
import os
import re
import shutil
import smtplib
import socket
import ssl
import subprocess
import sys
import time
import unittest
from pathlib import Path
from typing import Any

_E2E_DIR = str(Path(__file__).resolve().parent)
if _E2E_DIR not in sys.path:
    sys.path.insert(0, _E2E_DIR)

import harness as h  # noqa: E402

LIVE_LLM_MODEL = "RadixArk/Qwen3.8-Flash-Next-NVFP4"


def _load_script_module(rel_path: str, module_name: str) -> Any:
    """Import a repo Python script by path without modifying repo files."""
    scripts_dir = str(h.REPO_ROOT / "scripts")
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    target = h.REPO_ROOT / rel_path
    spec = importlib.util.spec_from_file_location(module_name, target)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load module spec from {target}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _parse_last_json_line(text: str) -> dict[str, Any]:
    for line in reversed((text or "").splitlines()):
        stripped = line.strip()
        if stripped.startswith("{") and stripped.endswith("}"):
            parsed = json.loads(stripped)
            if isinstance(parsed, dict):
                return parsed
    raise AssertionError(f"Expected JSON object line in output, got: {text!r}")


# =====================================================================
# R1.1 — Live LLM Wiring Boundaries (6 tests)
# =====================================================================


class TestTier2R11LiveLlmBoundaries(unittest.TestCase):
    """Tier 2 boundary tests T2-R1.1-01 .. T2-R1.1-06."""

    def test_t2_r1_1_01_cli_rejects_non_loopback_plain_http_base_url(self) -> None:
        """T2-R1.1-01: computer_orchestrator.py refuses non-loopback http:// with exit 2."""
        with h.E2EContext() as ctx:
            res = h.run_python_script(
                "scripts/computer_orchestrator.py",
                [
                    "--once",
                    "--base-url",
                    "http://192.168.0.95:8808",
                    "--token-file",
                    str(ctx.token_file),
                ],
                env={"AITOWN_ADMIN_TOKEN": "", "ADMIN_TOKEN": ""},
            )
            self.assertEqual(res.returncode, 2, msg=res.stderr)
            self.assertIn("https", res.stderr.lower())
            self.assertIn("loopback", res.stderr.lower())
            h.assert_no_secrets_leaked(res.stdout + res.stderr, [ctx.admin_token])
            self.assertEqual(h.validate_base_url("http://127.0.0.1:8808"), "http://127.0.0.1:8808")
            with self.assertRaises(ValueError):
                h.validate_base_url("http://192.168.0.95:8808")

    def test_t2_r1_1_02_task_runner_fails_closed_on_503_invalid_json_and_unreachable(self) -> None:
        """T2-R1.1-02: TASK_RUNNER_SCRIPT exits 1 with {ok:false,error:...} on LLM faults & sends batch priority."""
        with h.E2EContext(start_llm=True) as ctx:
            assert ctx.llm is not None and ctx.temp_dir is not None
            shim_dir = ctx.temp_dir / "bin"
            base_dir = ctx.temp_dir / "workspaces"
            trace_file = ctx.temp_dir / "docker_trace.json"
            h.make_fake_docker_shim(shim_dir, mode="exec_task_runner", trace_file=trace_file)

            orch_text = (h.REPO_ROOT / "scripts" / "computer_orchestrator.py").read_text(encoding="utf-8")
            has_spark_priority = "X-Spark-Priority" in orch_text
            if ctx.strict_repo or ctx.mode == "live":
                self.assertTrue(
                    has_spark_priority,
                    "computer_orchestrator.py must send X-Spark-Priority: batch on LLM requests",
                )

            cases = [
                ("http_503", ctx.llm.base_url),
                ("invalid_json", ctx.llm.base_url),
                ("unreachable", f"http://127.0.0.1:{h.find_free_port()}/v1"),
            ]
            for label, llm_url in cases:
                with self.subTest(case=label):
                    if label in ("http_503", "invalid_json"):
                        ctx.llm.set_fail_mode(label)
                    res = h.run_python_script(
                        "scripts/computer_orchestrator.py",
                        [
                            "--ch",
                            "110",
                            "--prompt",
                            "Check Ballantyne weather",
                            "--mode",
                            "task",
                            "--base-dir",
                            str(base_dir),
                        ],
                        env={
                            "AITOWN_LLM_BASE_URL": llm_url,
                            "AITOWN_LLM_API_KEY": "e2e-llm-key-002",
                            "AITOWN_LLM_MODEL": LIVE_LLM_MODEL,
                        },
                        path_prepend=shim_dir,
                    )
                    self.assertEqual(res.returncode, 1, msg=f"{label}: {res.stdout}\n{res.stderr}")
                    payload = _parse_last_json_line(res.stdout)
                    self.assertFalse(payload.get("ok"))
                    self.assertEqual(payload.get("mode"), "task")
                    self.assertTrue(payload.get("error"))
                    self.assertNotIn("content", payload)
                    h.assert_no_secrets_leaked(res.stdout + res.stderr, ["e2e-llm-key-002"])
                    if has_spark_priority and label in ("http_503", "invalid_json"):
                        last_headers = {
                            k.lower(): v for k, v in ctx.llm.requests[-1]["headers"].items()
                        }
                        self.assertEqual(last_headers.get("x-spark-priority"), "batch")

    def test_t2_r1_1_03_interval_sec_zero_or_negative_safe_handling(self) -> None:
        """T2-R1.1-03: --interval-sec 0 or -5 is rejected or safely clamped without tight-spinning."""
        with h.E2EContext() as ctx:
            has_interval = ctx.has_wave3_artifact("computer_orchestrator_interval")
            if ctx.strict_repo or ctx.mode == "live":
                self.assertTrue(
                    has_interval,
                    "computer_orchestrator.py must implement --interval-sec in Wave 3 strict/live mode",
                )

            for bad_val in ("0", "-5"):
                with self.subTest(interval_sec=bad_val):
                    res = h.run_python_script(
                        "scripts/computer_orchestrator.py",
                        ["--once", "--dry-run", "--interval-sec", bad_val],
                    )
                    self.assertLess(res.duration_sec, 5.0)
                    if has_interval:
                        self.assertIn(res.returncode, (0, 2), msg=res.stderr)
                    else:
                        self.assertEqual(res.returncode, 2)

            outbox_res = h.run_python_script(
                "scripts/stalwart_outbox_daemon.py",
                ["--once", "--dry-run", "--interval-sec", "0"],
            )
            self.assertEqual(outbox_res.returncode, 0, msg=outbox_res.stderr)
            self.assertLess(outbox_res.duration_sec, 5.0)

    def test_t2_r1_1_04_llm_api_key_in_0600_env_file_only_and_scrubbed_from_stderr(self) -> None:
        """T2-R1.1-04: AITOWN_LLM_API_KEY goes into 0600 --env-file only and is scrubbed on failure."""
        secret_key = "super-secret-llm-key-999"
        with h.E2EContext() as ctx:
            assert ctx.temp_dir is not None
            shim_dir = ctx.temp_dir / "bin"
            base_dir = ctx.temp_dir / "workspaces"
            trace_file = ctx.temp_dir / "docker_trace.json"
            h.make_fake_docker_shim(
                shim_dir,
                mode="fail_with_secret",
                trace_file=trace_file,
                secret_to_echo=secret_key,
            )

            res = h.run_python_script(
                "scripts/computer_orchestrator.py",
                [
                    "--ch",
                    "110",
                    "--prompt",
                    "Summarize neighborhood notes",
                    "--mode",
                    "task",
                    "--base-dir",
                    str(base_dir),
                ],
                env={
                    "AITOWN_LLM_BASE_URL": "http://127.0.0.1:18888/v1",
                    "AITOWN_LLM_API_KEY": secret_key,
                    "AITOWN_LLM_MODEL": LIVE_LLM_MODEL,
                },
                path_prepend=shim_dir,
            )
            self.assertEqual(res.returncode, 1)
            h.assert_no_secrets_leaked(res.stdout, [secret_key])
            h.assert_no_secrets_leaked(res.stderr, [secret_key])
            self.assertIn("***", res.stderr)

            trace = json.loads(trace_file.read_text(encoding="utf-8"))
            self.assertEqual(trace["env_file_mode"], "0o600")
            self.assertEqual(trace["env_vars"].get("AITOWN_LLM_API_KEY"), secret_key)
            self.assertNotIn(secret_key, " ".join(trace["argv"]))
            self.assertFalse(Path(trace["env_file_path"]).exists())

    def test_t2_r1_1_05_prompt_memory_timeout_bounds_and_host_ram_guard(self) -> None:
        """T2-R1.1-05: Empty/overflow prompt, excessive memoryMb, out-of-range timeoutSec & RAM/name hardening."""
        with h.E2EContext() as ctx:
            invalid_http_bodies = [
                ("empty_prompt", {"channelNumber": 110, "prompt": ""}),
                ("whitespace_prompt", {"channelNumber": 110, "prompt": "   \t\n "}),
                ("overflow_prompt", {"channelNumber": 110, "prompt": "x" * 4001}),
                ("memory_too_high", {"channelNumber": 110, "prompt": "valid prompt", "memoryMb": 1024}),
                ("memory_too_low", {"channelNumber": 110, "prompt": "valid prompt", "memoryMb": 64}),
                ("timeout_too_low", {"channelNumber": 110, "prompt": "valid prompt", "timeoutSec": 5}),
                ("timeout_too_high", {"channelNumber": 110, "prompt": "valid prompt", "timeoutSec": 1801}),
            ]
            for label, payload in invalid_http_bodies:
                with self.subTest(http_case=label):
                    res = ctx.post("/admin-api/computer/run", json_body=payload)
                    self.assertEqual(res.status, 400, msg=f"{label}: {res.text}")
                    self.assertIsInstance(res.json_data, dict)
                    self.assertFalse(res.json_data.get("ok"))

            for label, prompt_val in [("cli_empty", ""), ("cli_overflow", "x" * 4001)]:
                with self.subTest(cli_case=label):
                    res = h.run_python_script(
                        "scripts/computer_orchestrator.py",
                        ["--ch", "110", "--prompt", prompt_val, "--dry-run"],
                    )
                    self.assertEqual(res.returncode, 2, msg=res.stderr)

            res_clamp_hi = h.run_python_script(
                "scripts/computer_orchestrator.py",
                ["--ch", "110", "--prompt", "valid prompt", "--memory-mb", "2048", "--dry-run"],
            )
            self.assertEqual(res_clamp_hi.returncode, 0, msg=res_clamp_hi.stderr)
            self.assertIn("--memory=512m", res_clamp_hi.stdout)

            res_clamp_lo = h.run_python_script(
                "scripts/computer_orchestrator.py",
                ["--ch", "110", "--prompt", "valid prompt", "--memory-mb", "32", "--dry-run"],
            )
            self.assertEqual(res_clamp_lo.returncode, 0, msg=res_clamp_lo.stderr)
            self.assertIn("--memory=128m", res_clamp_lo.stdout)

            # Follow-up §1 hardening checks when landed or in strict_repo/live mode
            orch_text = (h.REPO_ROOT / "scripts" / "computer_orchestrator.py").read_text(encoding="utf-8")
            if ctx.strict_repo or ctx.mode == "live" or "MemAvailable" in orch_text:
                self.assertIn("MemAvailable", orch_text)
                self.assertRegex(
                    orch_text,
                    r"['\"]rm['\"]\s*,\s*['\"](?:-f|--force)['\"]|docker\s+rm\s+(?:-f|--force)",
                )

    def test_t2_r1_1_06_llm_bridge_port_conflict_and_port_separation(self) -> None:
        """T2-R1.1-06: deploy/llm-bridge.mjs fails cleanly with EADDRINUSE on occupied port & avoids :8080."""
        bridge_path = h.REPO_ROOT / "deploy" / "llm-bridge.mjs"
        bridge_text = bridge_path.read_text(encoding="utf-8")
        self.assertTrue("BRIDGE_PORT" in bridge_text or "LLM_BRIDGE_ROUTES" in bridge_text)
        self.assertNotRegex(bridge_text, r"BRIDGE_PORT\s*\?\?\s*8080")
        self.assertNotRegex(bridge_text, r"172\.17\.0\.1:8080")

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as occupant:
            occupant.bind(("127.0.0.1", 0))
            occupant.listen(1)
            occupied_port = int(occupant.getsockname()[1])
            target_port = h.find_free_port()

            env = os.environ.copy()
            env["BRIDGE_HOST"] = "127.0.0.1"
            env["BRIDGE_PORT"] = str(occupied_port)
            env["LLM_HOST"] = "127.0.0.1"
            env["LLM_PORT"] = str(target_port)

            proc = subprocess.run(
                ["node", str(bridge_path)],
                cwd=str(h.REPO_ROOT),
                env=env,
                capture_output=True,
                text=True,
                timeout=8.0,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("EADDRINUSE", proc.stderr)


# =====================================================================
# R1.2 — Unified Mind Sync Boundaries (6 tests)
# =====================================================================


class TestTier2R12MindSyncBoundaries(unittest.TestCase):
    """Tier 2 boundary tests T2-R1.2-01 .. T2-R1.2-06."""

    def test_t2_r1_2_01_complete_job_scrubs_pii_in_memory_writebacks(self) -> None:
        """T2-R1.2-01: memoryWritebacks scrub email, phone, URL, and OTP/ICCID codes."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            run_res = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Log neighborhood memory", "mode": "task"},
            )
            self.assertEqual(run_res.status, 200, msg=run_res.text)
            job_id = run_res.json_data["jobId"]

            claim_res = ctx.post(
                "/admin-api/computer/claim",
                {"workerId": "t2-worker", "channelNumber": 110},
            )
            self.assertEqual(claim_res.status, 200, msg=claim_res.text)
            self.assertTrue(claim_res.json_data.get("ok"))

            raw_email = "alice@gmail.com"
            raw_phone = "(919) 555-0199"
            raw_url = "https://evil.test/a?t=1"
            raw_code = "8901260000123456789"
            comp_res = ctx.post(
                "/admin-api/computer/complete",
                {
                    "channelNumber": 110,
                    "jobId": job_id,
                    "exitCode": 0,
                    "output": "done",
                    "memoryWritebacks": [
                        {
                            "kind": "observation",
                            "text": f"Met {raw_email} at {raw_phone} via {raw_url} iccid {raw_code}",
                            "importance": 7,
                            "placeName": "Not Just Coffee",
                        }
                    ],
                },
            )
            self.assertEqual(comp_res.status, 200, msg=comp_res.text)
            self.assertEqual(comp_res.json_data.get("memoriesWritten"), 1)

            mem_res = ctx.get("/admin-api/memories?ch=110")
            self.assertEqual(mem_res.status, 200, msg=mem_res.text)
            items = mem_res.json_data["items"]
            self.assertGreaterEqual(len(items), 1)
            stored_text = items[0]["text"]
            for raw in (raw_email, raw_phone, "evil.test", raw_code):
                self.assertNotIn(raw, stored_text)
            for placeholder in ("[email]", "[phone]", "[link]", "[code]"):
                self.assertIn(placeholder, stored_text)

    def test_t2_r1_2_02_complete_job_skips_empty_and_whitespace_writebacks(self) -> None:
        """T2-R1.2-02: Empty memoryWritebacks [] or whitespace-only entries insert zero blank rows."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            initial_count = len(ctx.get("/admin-api/memories?ch=110").json_data["items"])

            for label, wb in [
                ("empty_list", []),
                ("whitespace_entry", [{"kind": "observation", "text": "   \t\n ", "importance": 5}]),
            ]:
                with self.subTest(case=label):
                    run_res = ctx.post(
                        "/admin-api/computer/run",
                        {"channelNumber": 110, "prompt": f"Test {label}", "mode": "task"},
                    )
                    job_id = run_res.json_data["jobId"]
                    ctx.post("/admin-api/computer/claim", {"workerId": "t2-w", "channelNumber": 110})
                    comp_res = ctx.post(
                        "/admin-api/computer/complete",
                        {
                            "channelNumber": 110,
                            "jobId": job_id,
                            "exitCode": 0,
                            "output": "ok",
                            "memoryWritebacks": wb,
                        },
                    )
                    self.assertEqual(comp_res.status, 200, msg=comp_res.text)
                    self.assertEqual(comp_res.json_data.get("memoriesWritten"), 0)

            final_items = ctx.get("/admin-api/memories?ch=110").json_data["items"]
            self.assertEqual(len(final_items), initial_count)

    def test_t2_r1_2_03_complete_job_bounds_overflow_writebacks_and_long_text(self) -> None:
        """T2-R1.2-03: 50 writebacks and >4000-char text are bounded/truncated safely without 500."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            run_res = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Overflow writebacks test", "mode": "task"},
            )
            job_id = run_res.json_data["jobId"]
            ctx.post("/admin-api/computer/claim", {"workerId": "t2-w", "channelNumber": 110})

            writebacks = [
                {
                    "kind": "observation",
                    "text": f"entry-{i:02d}-" + ("a" * 4500 if i == 0 else "short note"),
                    "importance": 5,
                }
                for i in range(50)
            ]
            comp_res = ctx.post(
                "/admin-api/computer/complete",
                {
                    "channelNumber": 110,
                    "jobId": job_id,
                    "exitCode": 0,
                    "output": "done",
                    "memoryWritebacks": writebacks,
                },
            )
            self.assertEqual(comp_res.status, 200, msg=comp_res.text)
            written = int(comp_res.json_data.get("memoriesWritten", 0))
            self.assertGreater(written, 0)
            self.assertLessEqual(written, 20)

            mem_res = ctx.get("/admin-api/memories?ch=110")
            self.assertEqual(mem_res.status, 200)
            for item in mem_res.json_data["items"]:
                self.assertLessEqual(len(item["text"]), 500)
                self.assertTrue(item["text"].strip())

    def test_t2_r1_2_04_claim_job_fallback_seed_for_minimal_resident(self) -> None:
        """T2-R1.2-04: claimNextComputerJob succeeds with safe fallback identitySeed & no vault/persona secrets."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            target_ch = 110
            if ctx.mode == "harness":
                assert ctx.convex is not None
                target_ch = 777
                ctx.convex.seed_resident(
                    channel_number=target_ch,
                    hub_slug="raleigh",
                    name="Rowan Blake",
                    role="Resident",
                    persona_markdown="",
                    with_vault_secrets=True,
                )

            run_res = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": target_ch, "prompt": "Morning check", "mode": "task"},
            )
            self.assertEqual(run_res.status, 200, msg=run_res.text)
            claim_res = ctx.post(
                "/admin-api/computer/claim",
                {"workerId": "t2-min-worker", "channelNumber": target_ch},
            )
            self.assertEqual(claim_res.status, 200, msg=claim_res.text)
            self.assertTrue(claim_res.json_data.get("ok"))
            seed = claim_res.json_data["job"]["identitySeed"]
            self.assertEqual(seed["channelNumber"], target_ch)
            self.assertEqual(seed["chId"], f"ch{target_ch:04d}")
            self.assertIsInstance(seed["recentMemories"], list)
            self.assertIsInstance(seed["relationships"], list)
            self.assertIsInstance(seed["voiceProfile"], dict)
            if ctx.mode == "harness":
                self.assertEqual(seed["recentMemories"], [])
                self.assertEqual(seed["relationships"], [])

            serialized = json.dumps(seed)
            for key_name in h.SECRET_KEYS_FORBIDDEN_IN_SEEDS:
                self.assertNotIn(f'"{key_name}"', serialized)
            h.assert_no_secrets_leaked(
                serialized,
                [f"vault-pw-{target_ch}-secret", f"vault-app-pw-{target_ch}-secret", f"proxypass{target_ch}"],
            )

            # P0 security check: public watchChannel must not expose persona.characterfile.secrets
            queries_text = (h.REPO_ROOT / "convex" / "geo" / "queries.ts").read_text(encoding="utf-8")
            vault_text = (h.REPO_ROOT / "convex" / "geo" / "vaultCrypto.ts").read_text(encoding="utf-8")
            if ctx.strict_repo or ctx.mode == "live":
                self.assertNotIn(
                    "if (!masterKey) return plaintext;",
                    vault_text,
                    "vaultCrypto.ts must fail closed without VAULT_MASTER_KEY",
                )
                self.assertTrue(
                    "secrets" in queries_text and ("delete" in queries_text or "omit" in queries_text or "sanitize" in queries_text),
                    "queries.ts watchChannel must strip persona.characterfile.secrets & private fields",
                )

    def test_t2_r1_2_05_identity_md_workspace_permissions_and_no_traversal(self) -> None:
        """T2-R1.2-05: provision_workspace enforces 0700 on knowledge dir & refuses invalid/traversal channels."""
        with h.E2EContext() as ctx:
            assert ctx.temp_dir is not None
            shim_dir = ctx.temp_dir / "bin"
            base_dir = ctx.temp_dir / "workspaces"
            trace_file = ctx.temp_dir / "docker_trace.json"
            h.make_fake_docker_shim(shim_dir, mode="echo_args", trace_file=trace_file)

            perm_knowledge = base_dir / "ch0110" / "knowledge"
            perm_knowledge.mkdir(parents=True, exist_ok=True)
            os.chmod(perm_knowledge, 0o755)

            res110 = h.run_python_script(
                "scripts/computer_orchestrator.py",
                ["--ch", "110", "--prompt", "Check perms", "--mode", "shell", "--base-dir", str(base_dir)],
                path_prepend=shim_dir,
            )
            self.assertEqual(res110.returncode, 0, msg=res110.stderr)
            self.assertEqual(perm_knowledge.stat().st_mode & 0o777, 0o700)
            self.assertEqual((base_dir / "ch0110").stat().st_mode & 0o777, 0o700)

            res111 = h.run_python_script(
                "scripts/computer_orchestrator.py",
                ["--ch", "111", "--prompt", "Create fresh", "--mode", "shell", "--base-dir", str(base_dir)],
                path_prepend=shim_dir,
            )
            self.assertEqual(res111.returncode, 0, msg=res111.stderr)
            fresh_knowledge = base_dir / "ch0111" / "knowledge"
            self.assertTrue(fresh_knowledge.is_dir())
            self.assertEqual(fresh_knowledge.stat().st_mode & 0o777, 0o700)

            for bad_ch in ("0", "-1", "1621", "../etc"):
                bad_res = h.run_python_script(
                    "scripts/computer_orchestrator.py",
                    ["--ch", bad_ch, "--prompt", "Bad ch", "--dry-run"],
                )
                self.assertEqual(bad_res.returncode, 2)

            has_id_md = ctx.has_wave3_artifact("computer_orchestrator_identity_md")
            if ctx.strict_repo or ctx.mode == "live":
                self.assertTrue(has_id_md, "computer_orchestrator.py must write IDENTITY.md in Wave 3")
            if has_id_md and ctx.mode == "harness":
                assert ctx.token_file is not None
                ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Boot seed", "mode": "task"})
                once_res = h.run_python_script(
                    "scripts/computer_orchestrator.py",
                    [
                        "--once",
                        "--ch",
                        "110",
                        "--base-dir",
                        str(base_dir),
                        "--base-url",
                        ctx.base_url,
                        "--token-file",
                        str(ctx.token_file),
                    ],
                    env={"AITOWN_ADMIN_TOKEN": "", "ADMIN_TOKEN": ""},
                    path_prepend=shim_dir,
                )
                self.assertEqual(once_res.returncode, 0, msg=once_res.stderr)
                id_path = perm_knowledge / "IDENTITY.md"
                self.assertTrue(id_path.exists())
                self.assertEqual(id_path.resolve().parent, perm_knowledge.resolve())

    def test_t2_r1_2_06_computer_claim_rejects_query_param_token(self) -> None:
        """T2-R1.2-06: POST /admin-api/computer/claim?token=secret returns 400 and claims nothing."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            run_res = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Keep queued on 400", "mode": "task"},
            )
            self.assertEqual(run_res.status, 200)
            job_id = run_res.json_data["jobId"]

            r_qs = ctx.post(
                "/admin-api/computer/claim",
                json_body={"workerId": "w-qs", "channelNumber": 110},
                query_token="secret-leak",
            )
            self.assertEqual(r_qs.status, 400)
            ctx.assert_admin_headers(r_qs)
            self.assertIn("query", str(r_qs.json_data.get("error", "")).lower())

            r_qs2 = ctx.request(
                "POST",
                "/admin-api/computer/claim?admin_token=secret-leak",
                json_body={"workerId": "w-qs", "channelNumber": 110},
                auth_mode="none",
            )
            self.assertEqual(r_qs2.status, 400)
            ctx.assert_admin_headers(r_qs2)

            jobs_res = ctx.get("/admin-api/computer/jobs?ch=110&status=queued")
            self.assertEqual(jobs_res.status, 200)
            self.assertTrue(any(j["jobId"] == job_id for j in jobs_res.json_data["jobs"]))

            ctx.assert_auth_contract("POST", "/admin-api/computer/claim", {"workerId": "w-auth"})


# =====================================================================
# R1.3 — Auto-Grounded locationHistory -> # A Extractor Boundaries (6 tests)
# =====================================================================


class TestTier2R13PresenceBoundaries(unittest.TestCase):
    """Tier 2 boundary tests T2-R1.3-01 .. T2-R1.3-06."""

    def test_t2_r1_3_01_visit_below_category_dwell_minimum_rejected(self) -> None:
        """T2-R1.3-01: Visits under category dwell minimum (5m cafe < 15m, 20m park < 45m) are rejected."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            now_ms = int(time.time() * 1000)

            if ctx.mode == "harness":
                assert ctx.convex is not None
                ctx.convex.seed_visit(
                    channel_number=110,
                    visit_id="visit-short-cafe",
                    place_key="cafe-short",
                    place_name="Quick Stop Coffee",
                    category="cafe",
                    dwell_minutes=5,
                    activity_detail="Grabbed an espresso at the counter",
                )
                ctx.convex.seed_visit(
                    channel_number=110,
                    visit_id="visit-short-park",
                    place_key="park-short",
                    place_name="Freedom Park",
                    category="park",
                    dwell_minutes=20,
                    activity_detail="Walked around the pond briefly",
                )
                ext = ctx.post("/admin-api/presence/extract", {"ch": 110, "bypassSamplingForTest": True})
                self.assertEqual(ext.status, 200, msg=ext.text)
                self.assertEqual(ext.json_data["extractedCount"], 0)
                self.assertEqual(ext.json_data["skippedCount"], 2)

            for cat, dwell, min_req in [("cafe", 5, 15), ("park", 20, 45)]:
                with self.subTest(category=cat, dwell=dwell):
                    eval_res = ctx.post(
                        "/admin-api/presence/evaluate",
                        {
                            "channelNumber": 110,
                            "platform": "local_feed",
                            "draftText": "quiet morning stop near ballantyne commons before errands",
                            "localHour": 10,
                            "scheduledPostAt": now_ms,
                            "bypassSamplingForTest": True,
                            "visit": {
                                "visitId": f"eval-short-{cat}",
                                "placeKey": f"short-{cat}-key",
                                "placeName": f"Local {cat.title()}",
                                "category": cat,
                                "startedAt": now_ms - dwell * 60_000,
                                "endedAt": now_ms,
                                "activityDetail": "Picked up coffee and checked emails at table",
                            },
                        },
                    )
                    self.assertEqual(eval_res.status, 200, msg=eval_res.text)
                    data = eval_res.json_data
                    self.assertFalse(data["passed"])
                    self.assertFalse(data["checks"]["groundedInLog"])
                    self.assertEqual(data["decision"], "skip")
                    self.assertTrue(any(f"{min_req}m" in r or "dwell" in r.lower() for r in data["reasons"]))

    def test_t2_r1_3_02_forbidden_slop_phrases_and_links_flagged_rewrite(self) -> None:
        """T2-R1.3-02: Marketing slop phrases, '!!', and 'aitown.tv' trigger decision='rewrite'."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            now_ms = int(time.time() * 1000)
            active_hour = int(
                ctx.get("/admin-api/presence/profile?ch=110").json_data["voice"]["activeHourStart"]
            )
            slop_samples = [
                "this coffee shop is a true hidden gem on johnston road",
                "definitely a must-visit spot when you are in ballantyne",
                "their oat cortado is a complete game changer for mornings",
                "solid breakfast sandwich 10/10 would recommend to anyone",
                "really enjoyed sitting on the shaded patio this morning!!",
                "check out more neighborhood notes on aitown.tv this week",
            ]
            for idx, text in enumerate(slop_samples):
                with self.subTest(sample=text[:30]):
                    res = ctx.post(
                        "/admin-api/presence/evaluate",
                        {
                            "channelNumber": 110,
                            "platform": "local_feed",
                            "draftText": text,
                            "localHour": active_hour,
                            "scheduledPostAt": now_ms + (idx * 25 * 3_600_000),
                            "bypassSamplingForTest": True,
                            "visit": {
                                "visitId": f"visit-slop-{idx}",
                                "placeKey": f"place-slop-{idx}",
                                "placeName": "Not Just Coffee",
                                "category": "cafe",
                                "startedAt": now_ms - 30 * 60_000,
                                "endedAt": now_ms,
                                "activityDetail": "Sketched layout notes with a cortado",
                            },
                        },
                    )
                    self.assertEqual(res.status, 200, msg=res.text)
                    data = res.json_data
                    self.assertFalse(data["passed"])
                    self.assertEqual(data["decision"], "rewrite")
                    self.assertFalse(data["checks"]["authenticLocalVoice"])
                    self.assertGreaterEqual(len(data["reasons"]), 1)

    def test_t2_r1_3_03_datacenter_vpn_ip_and_distant_home_gps_blocked(self) -> None:
        """T2-R1.3-03: Datacenter/VPN IP classes and GPS >2km on home origin fail closed."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            now_ms = int(time.time() * 1000)
            bad_locations = [
                ("datacenter_ip", {"ipClass": "datacenter", "originMode": "home", "gpsLat": 35.0527, "gpsLng": -80.8481}),
                ("vpn_ip", {"ipClass": "vpn", "originMode": "home", "gpsLat": 35.0527, "gpsLng": -80.8481}),
                ("distant_home_gps", {"ipClass": "residential_home", "originMode": "home", "gpsLat": 35.1250, "gpsLng": -80.8481}),
            ]
            for label, loc in bad_locations:
                with self.subTest(case=label):
                    res = ctx.post(
                        "/admin-api/presence/evaluate",
                        {
                            "channelNumber": 110,
                            "platform": "local_feed",
                            "draftText": "quiet espresso stop before finishing client sketches",
                            "location": loc,
                            "localHour": 10,
                            "scheduledPostAt": now_ms,
                            "bypassSamplingForTest": True,
                            "visit": {
                                "visitId": f"visit-loc-{label}",
                                "placeKey": f"place-loc-{label}",
                                "placeName": "Not Just Coffee",
                                "category": "cafe",
                                "startedAt": now_ms - 30 * 60_000,
                                "endedAt": now_ms,
                                "activityDetail": "Sketched design notes with an iced coffee",
                            },
                        },
                    )
                    self.assertEqual(res.status, 200, msg=res.text)
                    data = res.json_data
                    self.assertFalse(data["passed"])
                    self.assertFalse(data["checks"]["timestampAndLocationMatch"])
                    self.assertEqual(data["decision"], "skip")

    def test_t2_r1_3_04_draft_approve_reject_404_and_401_auth(self) -> None:
        """T2-R1.3-04: Unknown draftId returns 404; missing/wrong auth returns 401; ?token= returns 400."""
        with h.E2EContext() as ctx:
            res_app = ctx.post("/admin-api/presence/drafts/approve", {"draftId": "draft-does-not-exist-999"})
            self.assertEqual(res_app.status, 404)
            ctx.assert_admin_headers(res_app)

            res_rej = ctx.post("/admin-api/presence/drafts/reject", {"draftId": "draft-does-not-exist-999"})
            self.assertEqual(res_rej.status, 404)
            ctx.assert_admin_headers(res_rej)

            ctx.assert_auth_contract(
                "POST",
                "/admin-api/presence/drafts/approve",
                {"draftId": "draft-0001"},
            )
            ctx.assert_auth_contract(
                "POST",
                "/admin-api/presence/drafts/reject",
                {"draftId": "draft-0001"},
            )

    def test_t2_r1_3_05_draft_invalid_transition_and_empty_edited_text(self) -> None:
        """T2-R1.3-05: Rejected->approved or approved->rejected returns 409; blank editedText returns 400."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            now_ms = int(time.time() * 1000)

            d1 = ctx.post(
                "/admin-api/presence/evaluate",
                {
                    "channelNumber": 110,
                    "platform": "local_feed",
                    "draftText": "iced americano at not just coffee before heading home",
                    "localHour": 10,
                    "scheduledPostAt": now_ms,
                    "bypassSamplingForTest": True,
                    "visit": {
                        "visitId": "v-trans-1",
                        "placeKey": "place-trans-1",
                        "placeName": "Not Just Coffee",
                        "category": "cafe",
                        "startedAt": now_ms - 30 * 60_000,
                        "endedAt": now_ms,
                        "activityDetail": "Read morning news with an americano",
                    },
                },
            ).json_data
            draft1_id = d1["draftId"]

            rej1 = ctx.post("/admin-api/presence/drafts/reject", {"draftId": draft1_id, "reviewNote": "skip"})
            self.assertEqual(rej1.status, 200)
            flip1 = ctx.post("/admin-api/presence/drafts/approve", {"draftId": draft1_id})
            self.assertIn(flip1.status, (400, 409))

            d2 = ctx.post(
                "/admin-api/presence/evaluate",
                {
                    "channelNumber": 111,
                    "platform": "local_feed",
                    "draftText": "dialing in new single origin pour over at the roastery",
                    "localHour": 10,
                    "scheduledPostAt": now_ms,
                    "bypassSamplingForTest": True,
                    "visit": {
                        "visitId": "v-trans-2",
                        "placeKey": "place-trans-2",
                        "placeName": "Ballantyne Roasters",
                        "category": "cafe",
                        "startedAt": now_ms - 35 * 60_000,
                        "endedAt": now_ms,
                        "activityDetail": "Cupped morning roast batches at the bar",
                    },
                },
            ).json_data
            draft2_id = d2["draftId"]

            blank_app = ctx.post(
                "/admin-api/presence/drafts/approve",
                {"draftId": draft2_id, "editedText": "   "},
            )
            self.assertEqual(blank_app.status, 400)

            ok_app = ctx.post(
                "/admin-api/presence/drafts/approve",
                {"draftId": draft2_id, "editedText": "morning roast cupping went smooth today"},
            )
            self.assertEqual(ok_app.status, 200)
            flip2 = ctx.post("/admin-api/presence/drafts/reject", {"draftId": draft2_id})
            self.assertIn(flip2.status, (400, 409))

    def test_t2_r1_3_06_fleet_14_day_cooldown_and_character_24h_cap_with_prior_skips(self) -> None:
        """T2-R1.3-06: 14-day fleet cooldown & 24h char cap hold even after >10 skipped drafts."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            now_ms = int(time.time() * 1000)
            active_110 = int(
                ctx.get("/admin-api/presence/profile?ch=110").json_data["voice"]["activeHourStart"]
            )
            active_111 = int(
                ctx.get("/admin-api/presence/profile?ch=111").json_data["voice"]["activeHourStart"]
            )

            first = ctx.post(
                "/admin-api/presence/evaluate",
                {
                    "channelNumber": 110,
                    "platform": "local_feed",
                    "draftText": "quiet espresso stop near providence before errands",
                    "localHour": active_110,
                    "scheduledPostAt": now_ms,
                    "bypassSamplingForTest": True,
                    "visit": {
                        "visitId": "v-cool-1",
                        "placeKey": "place-shared-biz-01",
                        "placeName": "Not Just Coffee",
                        "category": "cafe",
                        "startedAt": now_ms - 30 * 60_000,
                        "endedAt": now_ms,
                        "activityDetail": "Worked on portfolio sketches for half an hour",
                    },
                },
            )
            self.assertEqual(first.status, 200)
            self.assertTrue(first.json_data["passed"], msg=first.text)

            # Seed >10 skipped drafts afterward to guard against .take(10) pre-filter regression
            for i in range(12):
                skip_res = ctx.post(
                    "/admin-api/presence/evaluate",
                    {
                        "channelNumber": 110,
                        "platform": "local_feed",
                        "draftText": f"quick coffee run number {i} before morning work",
                        "localHour": active_110,
                        "scheduledPostAt": now_ms + (i + 1) * 60_000,
                        "bypassSamplingForTest": True,
                        "visit": {
                            "visitId": f"v-skip-noise-{i}",
                            "placeKey": f"place-noise-{i}",
                            "placeName": "Noise Cafe",
                            "category": "cafe",
                            "startedAt": now_ms - 5 * 60_000,
                            "endedAt": now_ms,
                            "activityDetail": "Brief stop at the counter for water",
                        },
                    },
                )
                self.assertEqual(skip_res.status, 200)
                self.assertFalse(skip_res.json_data["passed"])

            same_char = ctx.post(
                "/admin-api/presence/evaluate",
                {
                    "channelNumber": 110,
                    "platform": "local_feed",
                    "draftText": "picked up fresh sourdough loaf on the way back home",
                    "localHour": active_110,
                    "scheduledPostAt": now_ms + 2 * 3_600_000,
                    "bypassSamplingForTest": True,
                    "visit": {
                        "visitId": "v-cool-2",
                        "placeKey": "place-distinct-bakery-02",
                        "placeName": "Corner Bakery",
                        "category": "shop",
                        "startedAt": now_ms - 20 * 60_000,
                        "endedAt": now_ms,
                        "activityDetail": "Grabbed a sourdough boule and rye rolls",
                    },
                },
            )
            self.assertEqual(same_char.status, 200)
            self.assertFalse(same_char.json_data["passed"])
            self.assertFalse(same_char.json_data["checks"]["noSpamAnomalies"])
            self.assertEqual(same_char.json_data["decision"], "skip")

            fleet_dup = ctx.post(
                "/admin-api/presence/evaluate",
                {
                    "channelNumber": 111,
                    "platform": "local_feed",
                    "draftText": "grabbed a quick afternoon cold brew at the counter",
                    "localHour": active_111,
                    "scheduledPostAt": now_ms + 3 * 86_400_000,
                    "bypassSamplingForTest": True,
                    "visit": {
                        "visitId": "v-cool-3",
                        "placeKey": "place-shared-biz-01",
                        "placeName": "Not Just Coffee",
                        "category": "cafe",
                        "startedAt": now_ms - 30 * 60_000,
                        "endedAt": now_ms,
                        "activityDetail": "Chatting with regular customers near patio",
                    },
                },
            )
            self.assertEqual(fleet_dup.status, 200)
            self.assertFalse(fleet_dup.json_data["passed"])
            self.assertFalse(fleet_dup.json_data["checks"]["noSpamAnomalies"])
            self.assertEqual(fleet_dup.json_data["decision"], "skip")
            self.assertTrue(any("14-day" in r or "cooldown" in r.lower() for r in fleet_dup.json_data["reasons"]))

            if ctx.strict_repo or ctx.mode == "live":
                gp_text = (h.REPO_ROOT / "convex" / "geo" / "groundedPresence.ts").read_text(encoding="utf-8")
                self.assertNotRegex(
                    gp_text,
                    r"\.take\(\s*(?:10|20)\s*\)\s*;[\s\S]{0,200}d\.passed",
                    "groundedPresence.ts must not .take(10) or .take(20) before filtering passed drafts",
                )


# =====================================================================
# R1.4 — Real Carolinas Local Feeds Boundaries (6 tests)
# =====================================================================


class TestTier2R14CarolinasFeedsBoundaries(unittest.TestCase):
    """Tier 2 boundary tests T2-R1.4-01 .. T2-R1.4-06."""

    def test_t2_r1_4_01_partial_upstream_500_degrades_gracefully(self) -> None:
        """T2-R1.4-01: NWS HTTP 500 still ingests NCDOT, SCDOT & RSS and records source error."""
        with h.E2EContext(start_feeds=True) as ctx:
            assert ctx.feeds is not None
            ctx.feeds.set_source_mode("nws", "http_500")

            sync_res = ctx.post("/admin-api/feeds/sync", {})
            self.assertEqual(sync_res.status, 200, msg=sync_res.text)
            data = sync_res.json_data
            self.assertTrue(data["ok"])
            self.assertFalse(data["sourceStatuses"]["nws"]["ok"])
            self.assertTrue(data["sourceStatuses"]["ncdot"]["ok"])
            self.assertTrue(data["sourceStatuses"]["scdot"]["ok"])
            self.assertTrue(data["sourceStatuses"]["rss"]["ok"])
            self.assertGreaterEqual(data["syncedCount"], 3)
            self.assertGreaterEqual(len(data["errors"]), 1)

            feeds_res = ctx.get("/admin-api/feeds")
            self.assertEqual(feeds_res.status, 200)
            sources = {item["source"] for item in feeds_res.json_data["items"]}
            self.assertNotIn("nws", sources)
            self.assertTrue({"ncdot", "scdot", "rss"}.issubset(sources))

    def test_t2_r1_4_02_malformed_rss_xml_and_non_json_traffic_skipped(self) -> None:
        """T2-R1.4-02: Malformed RSS XML and non-JSON traffic payloads degrade cleanly without crash."""
        with h.E2EContext(start_feeds=True) as ctx:
            assert ctx.feeds is not None
            ctx.feeds.set_source_mode("rss", "malformed")
            ctx.feeds.set_source_mode("ncdot", "malformed")

            sync_res = ctx.post("/admin-api/feeds/sync", {})
            self.assertEqual(sync_res.status, 200, msg=sync_res.text)
            data = sync_res.json_data
            self.assertTrue(data["ok"])
            self.assertFalse(data["sourceStatuses"]["rss"]["ok"])
            self.assertFalse(data["sourceStatuses"]["ncdot"]["ok"])
            self.assertTrue(data["sourceStatuses"]["nws"]["ok"])
            self.assertTrue(data["sourceStatuses"]["scdot"]["ok"])

            feeds_res = ctx.get("/admin-api/feeds")
            self.assertEqual(feeds_res.status, 200)
            sources = {item["source"] for item in feeds_res.json_data["items"]}
            self.assertEqual(sources, {"nws", "scdot"})

    def test_t2_r1_4_03_feed_xss_script_tags_and_oversized_summary_sanitized(self) -> None:
        """T2-R1.4-03: Script tags and oversized 10KB feed text are stripped/truncated safely."""
        with h.E2EContext(start_feeds=True) as ctx:
            assert ctx.feeds is not None
            ctx.feeds.set_source_mode("nws", "xss")
            ctx.feeds.set_source_mode("rss", "xss")

            sync_res = ctx.post("/admin-api/feeds/sync", {"sources": ["nws", "rss"]})
            self.assertEqual(sync_res.status, 200, msg=sync_res.text)

            feeds_res = ctx.get("/admin-api/feeds")
            self.assertEqual(feeds_res.status, 200)
            items = feeds_res.json_data["items"]
            self.assertEqual(len(items), 2)
            for item in items:
                combined = f"{item['title']} {item['summary']}"
                self.assertNotIn("<script", combined.lower())
                self.assertNotIn("alert(1)", combined)
                self.assertNotIn("window.pwn", combined)
                self.assertNotIn("<b>", combined.lower())

            cleaned = h.strip_html_xss("<script>evil()</script>" + ("A" * 10240), max_len=400)
            self.assertNotIn("<script", cleaned.lower())
            self.assertNotIn("evil()", cleaned)
            self.assertLessEqual(len(cleaned), 400)
            self.assertTrue(cleaned.endswith("..."))

    def test_t2_r1_4_04_expired_feed_items_excluded_by_default(self) -> None:
        """T2-R1.4-04: Expired feed items (expiresAt < now) are omitted from active GET /admin-api/feeds."""
        with h.E2EContext(start_feeds=True) as ctx:
            assert ctx.feeds is not None
            ctx.feeds.set_source_mode("nws", "expired")
            ctx.post("/admin-api/feeds/sync", {"sources": ["nws", "ncdot"]})

            active_res = ctx.get("/admin-api/feeds")
            self.assertEqual(active_res.status, 200)
            active_ids = {item["externalId"] for item in active_res.json_data["items"]}
            self.assertNotIn("nws-clt-001", active_ids)
            self.assertIn("ncdot-i485-001", active_ids)

            all_res = ctx.get("/admin-api/feeds?includeExpired=1")
            self.assertEqual(all_res.status, 200)
            all_ids = {item["externalId"] for item in all_res.json_data["items"]}
            self.assertIn("nws-clt-001", all_ids)

    def test_t2_r1_4_05_unknown_hub_and_extreme_limit_clamped(self) -> None:
        """T2-R1.4-05: Unknown hub returns empty items (or 400); extreme limit=9999/0/-5 clamped safely."""
        with h.E2EContext(start_feeds=True) as ctx:
            ctx.post("/admin-api/feeds/sync", {})

            unknown_res = ctx.get("/admin-api/feeds?hub=unknown-city&limit=9999")
            self.assertIn(unknown_res.status, (200, 400))
            if unknown_res.status == 200:
                self.assertEqual(unknown_res.json_data["items"], [])
                self.assertEqual(unknown_res.json_data["count"], 0)

            for lim in ("0", "-5", "9999", "notanumber"):
                with self.subTest(limit=lim):
                    res = ctx.get(f"/admin-api/feeds?limit={lim}")
                    self.assertEqual(res.status, 200, msg=res.text)
                    self.assertLessEqual(len(res.json_data["items"]), 100)

    def test_t2_r1_4_06_feeds_sync_and_read_auth_required(self) -> None:
        """T2-R1.4-06: /admin-api/feeds/sync and /admin-api/feeds enforce header-only auth (401/400)."""
        with h.E2EContext() as ctx:
            ctx.assert_auth_contract("POST", "/admin-api/feeds/sync", {"sources": ["nws"]})
            ctx.assert_auth_contract("GET", "/admin-api/feeds")


# =====================================================================
# R1.5 — Inbound @aitown.tv -> Stalwart IMAP Mirror & 1-Click Reply Boundaries (6 tests)
# =====================================================================


class TestTier2R15InboundMirrorReplyBoundaries(unittest.TestCase):
    """Tier 2 boundary tests T2-R1.5-01 .. T2-R1.5-06."""

    def test_t2_r1_5_01_unauthenticated_inbound_forces_pending_approval(self) -> None:
        """T2-R1.5-01: spf=fail/dkim=none sets senderAuthenticated=false and blocks auto-approval."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            al_res = ctx.post(
                "/admin-api/comms/reply-allowlist",
                {"channelNumber": 110, "allowlist": ["trusted@example.org"]},
            )
            self.assertEqual(al_res.status, 200)

            unauth = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channel": "gmail",
                    "toAddress": "ch0110@aitown.tv",
                    "fromAddress": "trusted@example.org",
                    "subject": "Spoofed SPF test",
                    "body": "Please confirm your address.",
                    "externalId": "<spoof-001@aitown.tv>",
                    "senderAuthenticated": False,
                    "autoDraftReply": True,
                },
            )
            self.assertEqual(unauth.status, 200, msg=unauth.text)
            self.assertFalse(unauth.json_data["comm"]["senderAuthenticated"])
            self.assertEqual(unauth.json_data["autoDraft"]["status"], "pending_approval")

            has_worker_auth = ctx.has_wave3_artifact("worker_sender_authenticated")
            if ctx.strict_repo or ctx.mode == "live":
                self.assertTrue(
                    has_worker_auth,
                    "workers/email-inbound/src/index.ts must forward senderAuthenticated in POST body",
                )

    def test_t2_r1_5_02_duplicate_inbound_external_id_deduplicated(self) -> None:
        """T2-R1.5-02: Duplicate externalId returns deduplicated=true with only 1 comm & 1 mirror item."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            ext_id = f"<dup-{int(time.time() * 1000)}@aitown.tv>"
            payload = {
                "channel": "gmail",
                "toAddress": "ch0110@aitown.tv",
                "fromAddress": "ch0442@aitown.tv",
                "subject": "Neighbor note",
                "body": "Coffee at 3pm?",
                "externalId": ext_id,
                "senderAuthenticated": True,
            }
            first = ctx.post("/admin-api/comms/inbound", payload)
            self.assertEqual(first.status, 200)
            self.assertFalse(first.json_data["deduplicated"])
            comm_id = first.json_data["comm"]["commId"]

            second = ctx.post("/admin-api/comms/inbound", payload)
            self.assertEqual(second.status, 200)
            self.assertTrue(second.json_data["deduplicated"])
            self.assertEqual(second.json_data["comm"]["commId"], comm_id)

            pend = ctx.get("/admin-api/comms/stalwart/mirror/pending?ch=110").json_data["items"]
            matches = [p for p in pend if p.get("externalId") == ext_id]
            self.assertEqual(len(matches), 1)

            hist = ctx.get("/admin-api/comms/history?ch=110").json_data["items"]
            hist_matches = [c for c in hist if c.get("externalId") == ext_id]
            self.assertEqual(len(hist_matches), 1)

    def test_t2_r1_5_03_mirror_ack_idempotency_and_unknown_comm_404(self) -> None:
        """T2-R1.5-03: Repeat /mirror/ack is idempotent; unknown commId returns 404."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            inbound = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channel": "gmail",
                    "toAddress": "ch0110@aitown.tv",
                    "fromAddress": "ch0442@aitown.tv",
                    "subject": "Mirror ack idempotency",
                    "body": "Testing IMAP mirror ack.",
                    "externalId": f"<mirror-ack-{int(time.time() * 1000)}@aitown.tv>",
                    "senderAuthenticated": True,
                },
            ).json_data
            comm_id = inbound["comm"]["commId"]

            ack1 = ctx.post(
                "/admin-api/comms/stalwart/mirror/ack",
                {"commId": comm_id, "imapUid": 101, "mailbox": "INBOX"},
            )
            self.assertEqual(ack1.status, 200)
            self.assertTrue(ack1.json_data["ok"])
            self.assertFalse(ack1.json_data["alreadyMirrored"])

            ack2 = ctx.post(
                "/admin-api/comms/stalwart/mirror/ack",
                {"commId": comm_id, "imapUid": 101, "mailbox": "INBOX"},
            )
            self.assertEqual(ack2.status, 200)
            self.assertTrue(ack2.json_data["ok"])
            self.assertTrue(ack2.json_data["alreadyMirrored"])

            missing = ctx.post(
                "/admin-api/comms/stalwart/mirror/ack",
                {"commId": "comm-does-not-exist-999", "imapUid": 1, "mailbox": "INBOX"},
            )
            self.assertEqual(missing.status, 404)

    def test_t2_r1_5_04_outbox_enqueue_rejects_crlf_subject_and_multi_recipient(self) -> None:
        """T2-R1.5-04: Outbox enqueue rejects CRLF header injection in subject and multi-recipients."""
        with h.E2EContext() as ctx:
            invalid_cases = [
                (
                    "crlf_subject",
                    {
                        "channelNumber": 110,
                        "toAddress": "ch0442@aitown.tv",
                        "subject": "Hi\r\nBcc: evil@example.com",
                        "body": "Body text",
                    },
                ),
                (
                    "lf_subject",
                    {
                        "channelNumber": 110,
                        "toAddress": "ch0442@aitown.tv",
                        "subject": "Hi\nX-Inject: yes",
                        "body": "Body text",
                    },
                ),
                (
                    "multi_recipient_comma",
                    {
                        "channelNumber": 110,
                        "toAddress": "ch0442@aitown.tv,ch0111@aitown.tv",
                        "subject": "Hello",
                        "body": "Body text",
                    },
                ),
                (
                    "multi_recipient_semicolon",
                    {
                        "channelNumber": 110,
                        "toAddress": "ch0442@aitown.tv;ch0111@aitown.tv",
                        "subject": "Hello",
                        "body": "Body text",
                    },
                ),
                (
                    "control_char_address",
                    {
                        "channelNumber": 110,
                        "toAddress": "ch0442@aitown.tv\nBcc:x@aitown.tv",
                        "subject": "Hello",
                        "body": "Body text",
                    },
                ),
            ]
            for label, body in invalid_cases:
                with self.subTest(case=label):
                    res = ctx.post("/admin-api/comms/stalwart/enqueue", body)
                    self.assertEqual(res.status, 400, msg=f"{label}: {res.text}")
                    self.assertFalse(res.json_data.get("ok"))

            outbox = ctx.get("/admin-api/comms/stalwart/outbox?ch=110").json_data["items"]
            self.assertEqual(len(outbox), 0)

    def test_t2_r1_5_05_tripped_bounce_brake_blocks_claim_and_external_sink_fails_closed(self) -> None:
        """T2-R1.5-05: Tripped bounce brake blocks claim; non-@aitown.tv sink blocked by TestSafetyError."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            with self.assertRaises(h.TestSafetyError):
                h.assert_internal_aitown_email("external-target@gmail.com")

            safe_to = h.assert_internal_aitown_email("ch0442@aitown.tv")

            for i in range(10):
                enq = ctx.post(
                    "/admin-api/comms/stalwart/enqueue",
                    {
                        "channelNumber": 110,
                        "toAddress": safe_to,
                        "subject": f"Sample delivery {i}",
                        "body": "Internal bounce brake test message.",
                    },
                ).json_data
                claim = ctx.post("/admin-api/comms/stalwart/claim", {"workerId": "w-brake"}).json_data
                self.assertFalse(claim.get("tripped"))
                ack_payload: dict[str, Any] = {
                    "mailId": enq["mailId"],
                    "status": "bounced" if i == 9 else "sent",
                }
                if i == 9:
                    ack_payload["bounceType"] = "hard"
                    ack_payload["smtpCode"] = 550
                ctx.post("/admin-api/comms/stalwart/ack", ack_payload)

            ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 110,
                    "toAddress": safe_to,
                    "subject": "Re: Blocked by brake",
                    "body": "Should stay queued while brake is tripped.",
                    "replyToCommId": "comm-00001",
                },
            )
            blocked = ctx.post("/admin-api/comms/stalwart/claim", {"workerId": "w-brake"})
            self.assertEqual(blocked.status, 200)
            self.assertFalse(blocked.json_data["ok"])
            self.assertTrue(blocked.json_data["tripped"])
            self.assertIsNone(blocked.json_data["job"])

    def test_t2_r1_5_06_inbound_unknown_recipient_404_and_worker_set_reject(self) -> None:
        """T2-R1.5-06: Unknown local part returns 404, worker calls setReject, & strict RFC5321/.zip checks."""
        with h.E2EContext() as ctx:
            res = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channel": "gmail",
                    "toAddress": "nobody9999@aitown.tv",
                    "fromAddress": "ch0110@aitown.tv",
                    "subject": "Unknown recipient",
                    "body": "Should reject.",
                },
            )
            self.assertEqual(res.status, 404)
            self.assertFalse(res.json_data.get("ok"))

            bun_bin = shutil.which("bun")
            worker_entry = h.REPO_ROOT / "workers" / "email-inbound" / "src" / "index.ts"
            worker_nm = h.REPO_ROOT / "workers" / "email-inbound" / "node_modules"
            if bun_bin and worker_entry.exists() and worker_nm.exists():
                driver = (
                    "import worker from './workers/email-inbound/src/index.ts';\n"
                    "const raw = new TextEncoder().encode("
                    "'From: ch0110@aitown.tv\\r\\nTo: nobody9999@aitown.tv\\r\\n"
                    "Subject: Test\\r\\nMessage-ID: <unk-1@aitown.tv>\\r\\n\\r\\nHello');\n"
                    "let rejected = null;\n"
                    "const msg = {\n"
                    "  from: 'ch0110@aitown.tv',\n"
                    "  to: 'nobody9999@aitown.tv',\n"
                    "  headers: new Headers({'authentication-results': 'spf=pass; dkim=pass'}),\n"
                    "  raw: new Response(raw).body,\n"
                    "  rawSize: raw.byteLength,\n"
                    "  setReject(r) { rejected = String(r); },\n"
                    "};\n"
                    "await worker.email(msg, {\n"
                    f"  AITOWN_ADMIN_TOKEN: {json.dumps(ctx.admin_token)},\n"
                    f"  AITOWN_INBOUND_URL: {json.dumps(ctx.base_url + '/admin-api/comms/inbound')},\n"
                    "});\n"
                    "console.log(JSON.stringify({rejected}));\n"
                )
                proc = subprocess.run(
                    [bun_bin, "-e", driver],
                    cwd=str(h.REPO_ROOT),
                    capture_output=True,
                    text=True,
                    timeout=10.0,
                )
                self.assertEqual(proc.returncode, 0, msg=proc.stderr)
                out = _parse_last_json_line(proc.stdout)
                self.assertIsNotNone(out.get("rejected"))
                self.assertIn("404", str(out["rejected"]))

            if ctx.strict_repo or ctx.mode == "live":
                worker_text = worker_entry.read_text(encoding="utf-8")
                reports_text = (h.REPO_ROOT / "workers" / "email-inbound" / "src" / "reports.ts").read_text(
                    encoding="utf-8"
                )
                self.assertIn("postmaster@aitown.tv", worker_text)
                self.assertIn("abuse@aitown.tv", worker_text)
                self.assertTrue(
                    "zip" in reports_text.lower() and ("PK" in reports_text or "inflate" in reports_text.lower()),
                    "workers/email-inbound/src/reports.ts must handle .zip DMARC reports",
                )


# =====================================================================
# R1.6 — Neighbor/Hub-Aware Peer Email Graph Boundaries (6 tests)
# =====================================================================


class TestTier2R16PeerGraphBoundaries(unittest.TestCase):
    """Tier 2 boundary tests T2-R1.6-01 .. T2-R1.6-06."""

    def test_t2_r1_6_01_out_of_range_and_non_numeric_channel_rejected(self) -> None:
        """T2-R1.6-01: Out-of-range (>1620, <=0) and non-numeric channel numbers return 400/404."""
        with h.E2EContext() as ctx:
            cases = [
                ("GET", "/admin-api/comms/peers?ch=9999", None, 404),
                ("GET", "/admin-api/comms/peers?ch=0", None, 400),
                ("GET", "/admin-api/comms/peers?ch=-5", None, 400),
                ("GET", "/admin-api/comms/peers?ch=abc", None, 400),
                ("POST", "/admin-api/comms/peers/suggest", {"channelNumber": 9999}, 404),
                ("POST", "/admin-api/comms/peers/suggest", {"channelNumber": 0}, 400),
            ]
            for method, path, body, expected in cases:
                with self.subTest(method=method, path=path, body=body):
                    res = ctx.request(method, path, json_body=body)
                    self.assertEqual(res.status, expected, msg=res.text)
                    self.assertFalse(res.json_data.get("ok"))

    def test_t2_r1_6_02_peers_limit_clamped_into_valid_range(self) -> None:
        """T2-R1.6-02: limit=0 clamps up to >=1 and limit=1000 clamps down to <=50."""
        with h.E2EContext() as ctx:
            if ctx.mode == "harness":
                assert ctx.convex is not None
                for ch in range(200, 260):
                    ctx.convex.seed_resident(channel_number=ch, hub_slug="ballantyne")

            r_zero = ctx.get("/admin-api/comms/peers?ch=110&limit=0")
            self.assertEqual(r_zero.status, 200)
            self.assertEqual(len(r_zero.json_data["peers"]), 1)

            r_huge = ctx.get("/admin-api/comms/peers?ch=110&limit=1000")
            self.assertEqual(r_huge.status, 200)
            self.assertLessEqual(len(r_huge.json_data["peers"]), 50)
            if ctx.mode == "harness":
                self.assertEqual(len(r_huge.json_data["peers"]), 50)

            r_bad = ctx.get("/admin-api/comms/peers?ch=110&limit=invalid")
            self.assertEqual(r_bad.status, 200)
            self.assertLessEqual(len(r_bad.json_data["peers"]), 50)

    def test_t2_r1_6_03_quarantined_and_retired_peers_excluded(self) -> None:
        """T2-R1.6-03: Quarantined computer and retired/inactive residents are excluded from peers."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            if ctx.mode == "harness":
                assert ctx.convex is not None
                ctx.convex.set_computer_status(111, "quarantined")
                ctx.convex.seed_resident(channel_number=112, hub_slug="ballantyne")
                ctx.convex.residents[112]["status"] = "retired"

            res = ctx.get("/admin-api/comms/peers?ch=110&limit=50")
            self.assertEqual(res.status, 200)
            returned_chs = {p["channelNumber"] for p in res.json_data["peers"]}
            self.assertNotIn(110, returned_chs)
            if ctx.mode == "harness":
                self.assertNotIn(111, returned_chs)
                self.assertNotIn(112, returned_chs)

    def test_t2_r1_6_04_all_hub_peers_on_cooldown_suppressed(self) -> None:
        """T2-R1.6-04: When all hub peers are within pair cooldown, suggestions are empty & cooldown annotated."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            enq = ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0111@aitown.tv",
                    "subject": "Recent coffee chat",
                    "body": "See you next week.",
                },
            )
            self.assertEqual(enq.status, 200)

            sug = ctx.post(
                "/admin-api/comms/peers/suggest",
                {"channelNumber": 110, "includeCrossHub": False, "limit": 10},
            )
            self.assertEqual(sug.status, 200, msg=sug.text)
            self.assertEqual(sug.json_data["peers"], [])
            self.assertEqual(sug.json_data["count"], 0)
            blocked = sug.json_data.get("blockedByCooldown") or []
            self.assertTrue(any(b["channelNumber"] == 111 and b["cooldownRemainingMs"] > 0 for b in blocked))

    def test_t2_r1_6_05_autonomy_dispatcher_fails_closed_on_500_or_empty_peers(self) -> None:
        """T2-R1.6-05: autonomy_dispatcher.py fails closed without crashing on 500 or empty peer responses."""
        import http.server
        import threading

        class FailingAdminHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                body = b'{"ok": false, "error": "upstream 500"}'
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        with h.E2EContext() as ctx:
            httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FailingAdminHandler)
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            try:
                fail_url = f"http://127.0.0.1:{httpd.server_address[1]}"
                res = h.run_python_script(
                    "scripts/autonomy_dispatcher.py",
                    [
                        "--once",
                        "--channels",
                        "110,442",
                        "--base-url",
                        fail_url,
                        "--token-file",
                        str(ctx.token_file),
                        "--json",
                    ],
                    env={"AITOWN_ADMIN_TOKEN": "", "ADMIN_TOKEN": ""},
                )
                self.assertEqual(res.returncode, 1, msg=res.stderr)
                self.assertNotIn("Traceback", res.stderr)
                self.assertIn("fetch_failed", res.stdout)
                h.assert_no_secrets_leaked(res.stdout + res.stderr, [ctx.admin_token])
            finally:
                httpd.shutdown()
                httpd.server_close()
                thread.join(timeout=2.0)

            res_ok = h.run_python_script(
                "scripts/autonomy_dispatcher.py",
                [
                    "--once",
                    "--channels",
                    "500",
                    "--base-url",
                    ctx.base_url,
                    "--token-file",
                    str(ctx.token_file),
                    "--dry-run",
                    "--json",
                ],
                env={"AITOWN_ADMIN_TOKEN": "", "ADMIN_TOKEN": ""},
            )
            self.assertEqual(res_ok.returncode, 0, msg=res_ok.stderr)
            self.assertNotIn("Traceback", res_ok.stderr)

    def test_t2_r1_6_06_peers_rejects_query_param_token(self) -> None:
        """T2-R1.6-06: GET /admin-api/comms/peers?ch=110&token=leak returns 400 with security headers."""
        with h.E2EContext() as ctx:
            ctx.assert_auth_contract("GET", "/admin-api/comms/peers?ch=110")
            r_admin_tok = ctx.request(
                "GET",
                "/admin-api/comms/peers?ch=110&admin_token=leak",
                auth_mode="none",
            )
            self.assertEqual(r_admin_tok.status, 400)
            ctx.assert_admin_headers(r_admin_tok)


# =====================================================================
# R1.7 — Cohort Onboarding, Proxy Resolver & mail.aitown.tv TLS Boundaries (6 tests)
# =====================================================================


class TestTier2R17CohortProxyTlsBoundaries(unittest.TestCase):
    """Tier 2 boundary tests T2-R1.7-01 .. T2-R1.7-06."""

    def test_t2_r1_7_01_permissive_0644_0755_token_and_proxy_map_rejected(self) -> None:
        """T2-R1.7-01: 0644/0755 token (~/.aitown-admin-token included) or proxy map files are refused."""
        with h.E2EContext() as ctx:
            assert ctx.temp_dir is not None
            tok_0644 = h.make_secret_file(ctx.temp_dir, "tok-644", ctx.admin_token + "\n", mode=0o644)
            tok_0755 = h.make_secret_file(ctx.temp_dir, "tok-755", ctx.admin_token + "\n", mode=0o755)

            for bad_tok in (tok_0644, tok_0755):
                with self.subTest(token_file=bad_tok.name):
                    with self.assertRaises(PermissionError):
                        h.load_admin_token(token_file=bad_tok)
                    res = h.run_python_script(
                        "scripts/computer_orchestrator.py",
                        [
                            "--once",
                            "--base-url",
                            ctx.base_url,
                            "--token-file",
                            str(bad_tok),
                        ],
                        env={"AITOWN_ADMIN_TOKEN": "", "ADMIN_TOKEN": ""},
                    )
                    self.assertEqual(res.returncode, 2, msg=res.stderr)
                    self.assertIn("0600", res.stderr)
                    h.assert_no_secrets_leaked(res.stdout + res.stderr, [ctx.admin_token])

            # Default ~/.aitown-admin-token 0644 check (Follow-up §1)
            fake_home = ctx.temp_dir / "fake_home"
            h.make_secret_file(fake_home, ".aitown-admin-token", ctx.admin_token + "\n", mode=0o644)
            with self.assertRaises(PermissionError):
                h.load_admin_token(environ={"HOME": str(fake_home)})

            has_proxy_map = ctx.has_wave3_artifact("computer_orchestrator_proxy_map")
            has_cohort = ctx.has_wave3_artifact("cohort_onboard")
            if ctx.strict_repo or ctx.mode == "live":
                self.assertTrue(has_proxy_map, "computer_orchestrator.py must implement 0600 proxy map resolver")
                self.assertTrue(has_cohort, "scripts/cohort_onboard.py must exist in Wave 3")
                home_res = h.run_python_script(
                    "scripts/computer_orchestrator.py",
                    ["--once", "--base-url", ctx.base_url],
                    env={"HOME": str(fake_home), "AITOWN_ADMIN_TOKEN": "", "ADMIN_TOKEN": ""},
                )
                self.assertEqual(home_res.returncode, 2, msg=home_res.stderr)
                self.assertIn("0600", home_res.stderr)

            if has_proxy_map:
                bad_map = h.make_secret_file(
                    ctx.temp_dir,
                    "proxy-map-644.json",
                    json.dumps({"110": "http://u1:pw123@10.0.0.2:3128"}),
                    mode=0o644,
                )
                pm_res = h.run_python_script(
                    "scripts/computer_orchestrator.py",
                    ["--ch", "110", "--prompt", "Proxy perm check", "--dry-run"],
                    env={"AITOWN_PROXY_MAP_FILE": str(bad_map)},
                )
                self.assertNotEqual(pm_res.returncode, 0)
                self.assertIn("0600", pm_res.stderr)
                h.assert_no_secrets_leaked(pm_res.stdout + pm_res.stderr, ["pw123"])

            if has_cohort:
                co_res = h.run_python_script(
                    "scripts/cohort_onboard.py",
                    ["--channels", "110", "--base-url", ctx.base_url, "--token-file", str(tok_0644)],
                    env={"AITOWN_ADMIN_TOKEN": "", "ADMIN_TOKEN": ""},
                )
                self.assertNotEqual(co_res.returncode, 0)
                self.assertIn("0600", co_res.stderr)

    def test_t2_r1_7_02_cohort_onboard_rejects_invalid_channels_without_partial_writes(self) -> None:
        """T2-R1.7-02: POST /admin-api/cohort/onboard rejects 0, 1621, [] atomically with 400."""
        with h.E2EContext() as ctx:
            before = ctx.get("/admin-api/cohort/status").json_data

            for bad_payload in (
                {"channels": []},
                {"channels": [0]},
                {"channels": [1621]},
                {"channels": [999, 1621]},
            ):
                with self.subTest(payload=bad_payload):
                    res = ctx.post("/admin-api/cohort/onboard", bad_payload)
                    self.assertEqual(res.status, 400, msg=res.text)
                    self.assertFalse(res.json_data.get("ok"))

            after = ctx.get("/admin-api/cohort/status").json_data
            self.assertEqual(after["computersProvisioned"], before["computersProvisioned"])
            self.assertEqual(after["totalResidents"], before["totalResidents"])

    def test_t2_r1_7_03_proxy_credentials_scrubbed_and_no_proxy_excludes_llm_host(self) -> None:
        """T2-R1.7-03: Proxy secret pw123 scrubbed everywhere & NO_PROXY excludes AITOWN_LLM_BASE_URL host."""
        proxy_url = "http://u1:pw123@10.0.0.2:3128"
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            assert ctx.temp_dir is not None and ctx.token_file is not None
            shim_dir = ctx.temp_dir / "bin"
            base_dir = ctx.temp_dir / "workspaces"
            trace_file = ctx.temp_dir / "docker_trace.json"
            h.make_fake_docker_shim(
                shim_dir,
                mode="fail_with_secret",
                trace_file=trace_file,
                secret_to_echo=proxy_url,
            )

            ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Proxy scrub test", "mode": "task"},
            )

            env_overrides: dict[str, str] = {
                "AITOWN_ADMIN_TOKEN": "",
                "ADMIN_TOKEN": "",
                "AITOWN_LLM_BASE_URL": "https://api.mikee.ai/v1",
                "AITOWN_LLM_MODEL": LIVE_LLM_MODEL,
                "NO_PROXY": "127.0.0.1,localhost",
            }
            if ctx.has_wave3_artifact("computer_orchestrator_proxy_map"):
                pm_file = h.make_secret_file(
                    ctx.temp_dir,
                    "proxy-map.json",
                    json.dumps({"110": proxy_url}),
                    mode=0o600,
                )
                env_overrides["AITOWN_PROXY_MAP_FILE"] = str(pm_file)
            else:
                env_overrides["HTTP_PROXY"] = proxy_url
                env_overrides["HTTPS_PROXY"] = proxy_url

            res = h.run_python_script(
                "scripts/computer_orchestrator.py",
                [
                    "--once",
                    "--ch",
                    "110",
                    "--base-dir",
                    str(base_dir),
                    "--base-url",
                    ctx.base_url,
                    "--token-file",
                    str(ctx.token_file),
                ],
                env=env_overrides,
                path_prepend=shim_dir,
            )
            self.assertEqual(res.returncode, 1)
            h.assert_no_secrets_leaked(
                res.stdout.replace("://***:***@", "://"),
                ["pw123", ctx.admin_token],
            )
            h.assert_no_secrets_leaked(
                res.stderr.replace("://***:***@", "://"),
                ["pw123", ctx.admin_token],
            )
            self.assertIn("***:***", res.stdout)

            trace = json.loads(trace_file.read_text(encoding="utf-8"))
            self.assertEqual(trace["env_file_mode"], "0o600")
            self.assertEqual(trace["env_vars"].get("HTTP_PROXY"), proxy_url)
            self.assertNotIn("pw123", " ".join(trace["argv"]))
            self.assertFalse(Path(trace["env_file_path"]).exists())

            no_proxy_val = trace["env_vars"].get("NO_PROXY", "")
            if ctx.strict_repo or ctx.mode == "live":
                self.assertIn("api.mikee.ai", no_proxy_val)
            if "api.mikee.ai" in no_proxy_val:
                self.assertIn("127.0.0.1", no_proxy_val)

            jobs = ctx.get("/admin-api/computer/jobs?ch=110").json_data["jobs"]
            self.assertGreaterEqual(len(jobs), 1)
            h.assert_no_secrets_leaked(
                json.dumps(jobs[0]).replace("://***:***@", "://"),
                ["pw123", ctx.admin_token],
            )

    def test_t2_r1_7_04_untrusted_tls_cert_rejected_fail_closed(self) -> None:
        """T2-R1.7-04: Untrusted self-signed STARTTLS cert triggers SSLCertVerificationError (no CERT_NONE)."""
        if not h.openssl_available():
            raise RuntimeError("openssl CLI required for TLS verification test")

        with h.E2EContext() as ctx:
            assert ctx.temp_dir is not None
            bundle = h.generate_ephemeral_tls_bundle(ctx.temp_dir / "tls")

            with h.MockStartTlsSmtpServer(bundle.untrusted_cert, bundle.untrusted_key) as smtp_srv:
                strict_ctx = ssl.create_default_context(cafile=str(bundle.ca_cert))
                with smtplib.SMTP("127.0.0.1", smtp_srv.port, timeout=5.0) as client:
                    with self.assertRaises(ssl.SSLCertVerificationError):
                        client.starttls(context=strict_ctx)
                self.assertEqual(smtp_srv.received_messages, [])

            has_tls_fix = ctx.has_wave3_artifact("stalwart_send_tls")
            if ctx.strict_repo or ctx.mode == "live":
                self.assertTrue(
                    has_tls_fix,
                    "scripts/stalwart_send.py must remove blind ssl.CERT_NONE bypass",
                )
            if has_tls_fix:
                send_text = (h.REPO_ROOT / "scripts" / "stalwart_send.py").read_text(encoding="utf-8")
                self.assertNotIn("CERT_NONE", send_text)
                self.assertNotIn("check_hostname = False", send_text)

    def test_t2_r1_7_05_stalwart_send_external_daily_warmup_cap_and_display_name(self) -> None:
        """T2-R1.7-05: Day-1 external send cap (50) raises RuntimeError; display-name @aitown.tv handled."""
        stalwart_send = _load_script_module("scripts/stalwart_send.py", "e2e_stalwart_send")
        with h.E2EContext() as ctx:
            assert ctx.temp_dir is not None
            warmup_file = ctx.temp_dir / "warmup-state.json"
            today = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
            warmup_file.write_text(
                json.dumps({"start_date": today, "counts": {today: 50}}),
                encoding="utf-8",
            )
            orig_path = stalwart_send.WARMUP_STATE_PATH
            try:
                stalwart_send.WARMUP_STATE_PATH = str(warmup_file)
                self.assertEqual(stalwart_send.daily_cap(1), 50)
                self.assertEqual(stalwart_send.daily_cap(2), 70)
                with self.assertRaises(RuntimeError) as cm:
                    stalwart_send.check_and_increment_warmup(is_external=True)
                self.assertIn("Fresh-IP warmup cap reached", str(cm.exception))

                sent_count, cap = stalwart_send.check_and_increment_warmup(is_external=False)
                self.assertEqual(sent_count, 50)
                self.assertEqual(cap, 50)
            finally:
                stalwart_send.WARMUP_STATE_PATH = orig_path

            # Display-name internal recipient ("Maya Lin <ch0110@aitown.tv>") must parse as @aitown.tv
            parsed_addr = email.utils.parseaddr("Maya Lin <ch0110@aitown.tv>")[1].lower()
            self.assertEqual(h.assert_internal_aitown_email(parsed_addr), "ch0110@aitown.tv")
            if ctx.strict_repo or ctx.mode == "live":
                send_text = (h.REPO_ROOT / "scripts" / "stalwart_send.py").read_text(encoding="utf-8")
                self.assertIn("parseaddr", send_text)

    def test_t2_r1_7_06_cohort_onboard_rejects_non_loopback_http_base_url(self) -> None:
        """T2-R1.7-06: cohort_onboard.py and Wave 3 CLIs reject --base-url http://aitown.tv with exit 2."""
        with h.E2EContext() as ctx:
            has_cohort = ctx.has_wave3_artifact("cohort_onboard")
            if ctx.strict_repo or ctx.mode == "live":
                self.assertTrue(has_cohort, "scripts/cohort_onboard.py must exist in Wave 3")

            if has_cohort:
                res = h.run_python_script(
                    "scripts/cohort_onboard.py",
                    [
                        "--channels",
                        "110",
                        "--base-url",
                        "http://aitown.tv",
                        "--token-file",
                        str(ctx.token_file),
                    ],
                    env={"AITOWN_ADMIN_TOKEN": "", "ADMIN_TOKEN": ""},
                )
                self.assertEqual(res.returncode, 2, msg=res.stderr)
                self.assertIn("https", res.stderr.lower())
                h.assert_no_secrets_leaked(res.stdout + res.stderr, [ctx.admin_token])

            for script in ("scripts/autonomy_dispatcher.py", "scripts/stalwart_outbox_daemon.py"):
                with self.subTest(script=script):
                    cli_res = h.run_python_script(
                        script,
                        ["--once", "--base-url", "http://aitown.tv", "--token-file", str(ctx.token_file)],
                        env={"AITOWN_ADMIN_TOKEN": "", "ADMIN_TOKEN": ""},
                    )
                    self.assertNotEqual(cli_res.returncode, 0, msg=cli_res.stderr)
                    self.assertIn("https", cli_res.stderr.lower())
                    h.assert_no_secrets_leaked(cli_res.stdout + cli_res.stderr, [ctx.admin_token])


# =====================================================================
# R1.8 — Unified /admin-api/overview KPIs & LLM Telemetry Boundaries (6 tests)
# =====================================================================


class TestTier2R18OverviewTelemetryBoundaries(unittest.TestCase):
    """Tier 2 boundary tests T2-R1.8-01 .. T2-R1.8-06."""

    def test_t2_r1_8_01_overview_empty_db_safe_zero_kpis_no_nan(self) -> None:
        """T2-R1.8-01: Empty/fresh DB returns 200 with zeroed Wave 2+3 KPIs and no NaN/500."""
        with h.E2EContext() as ctx:
            if ctx.mode == "harness":
                assert ctx.convex is not None
                with ctx.convex.lock:
                    ctx.convex.residents.clear()
                    ctx.convex.esims.clear()
                    ctx.convex.gmails.clear()
                    ctx.convex.devices.clear()
                    ctx.convex.relationships.clear()

            res = ctx.get("/admin-api/overview")
            self.assertEqual(res.status, 200, msg=res.text)
            self.assertNotIn("NaN", res.text)
            self.assertNotIn("Infinity", res.text)
            data = res.json_data
            self.assertTrue(data["ok"])
            for k in h.WAVE2_OVERVIEW_KEYS:
                self.assertIn(k, data)
            for k in h.WAVE3_OVERVIEW_KEYS:
                self.assertIn(k, data)

            telem = data["llmTelemetry"]
            self.assertEqual(telem["totalCalls"], 0)
            self.assertEqual(telem["errorCount"], 0)
            self.assertEqual(telem["fallbackCount"], 0)
            self.assertEqual(telem["fallbackRate"], 0)
            self.assertIn(telem["avgLatencyMs"], (0, 0.0, None))
            self.assertFalse(data["deliverability"]["hasData"])
            self.assertEqual(data["alerts"]["openCount"], 0)
            self.assertEqual(data["computers"]["activeJobs"], 0)
            self.assertEqual(data["groundedPresence"]["totalDrafts"], 0)
            self.assertEqual(data["stalwart"]["queued"], 0)

    def test_t2_r1_8_02_telemetry_post_rejects_negative_latency_and_invalid_tier_source(self) -> None:
        """T2-R1.8-02: Invalid source/tier, missing model, or negative/non-numeric latencyMs returns 400."""
        with h.E2EContext() as ctx:
            invalid_rows = [
                ("negative_latency", {"source": "computer_worker", "tier": "bridge", "model": LIVE_LLM_MODEL, "latencyMs": -10}),
                ("invalid_tier", {"source": "computer_worker", "tier": "ultra", "model": LIVE_LLM_MODEL, "latencyMs": 120}),
                ("invalid_source", {"source": "rogue", "tier": "fast", "model": LIVE_LLM_MODEL, "latencyMs": 120}),
                ("empty_model", {"source": "convex", "tier": "hero", "model": "", "latencyMs": 120}),
                ("nan_latency", {"source": "convex", "tier": "fast", "model": LIVE_LLM_MODEL, "latencyMs": "not-a-num"}),
            ]
            for label, payload in invalid_rows:
                with self.subTest(case=label):
                    res = ctx.post("/admin-api/llm/telemetry", payload)
                    self.assertEqual(res.status, 400, msg=f"{label}: {res.text}")
                    self.assertFalse(res.json_data.get("ok"))

            if ctx.mode == "harness":
                telem = ctx.get("/admin-api/llm/telemetry").json_data
                self.assertEqual(telem["totalCalls"], 0)

    def test_t2_r1_8_03_telemetry_error_kind_scrubbed_and_truncated(self) -> None:
        """T2-R1.8-03: errorKind containing bearer/URL secrets and >500 chars is scrubbed and truncated."""
        with h.E2EContext() as ctx:
            ctx.require_safe_mutations(self)
            secret_tok = "supersecret-tok-123456"
            secret_pw = "pass999"
            raw_err = (
                f"Authorization: Bearer {secret_tok} "
                f"https://u:{secret_pw}@host.internal/api " + ("x" * 600)
            )
            post_res = ctx.post(
                "/admin-api/llm/telemetry",
                {
                    "source": "computer_worker",
                    "tier": "bridge",
                    "model": LIVE_LLM_MODEL,
                    "latencyMs": 250,
                    "fallbackUsed": True,
                    "ok": False,
                    "errorKind": raw_err,
                    "channelNumber": 110,
                },
            )
            self.assertEqual(post_res.status, 200, msg=post_res.text)

            get_res = ctx.get("/admin-api/llm/telemetry?limit=5")
            self.assertEqual(get_res.status, 200)
            items = get_res.json_data["items"]
            self.assertGreaterEqual(len(items), 1)
            stored_err = str(items[0]["errorKind"] or "")
            self.assertLessEqual(len(stored_err), 200)
            self.assertIn("***", stored_err)
            self.assertNotIn(secret_tok, stored_err)
            self.assertNotIn(secret_pw, stored_err)
            h.assert_no_secrets_leaked(
                stored_err.replace("://***:***@", "://"),
                [secret_tok, secret_pw],
            )

    def test_t2_r1_8_04_overview_rejects_missing_or_wrong_admin_token(self) -> None:
        """T2-R1.8-04: GET /admin-api/overview with missing or wrong token returns 401 without KPI leaks."""
        with h.E2EContext(start_proxy=(os.environ.get("AITOWN_BASE_URL", "").strip() == "")) as ctx:
            for label, kwargs in [
                ("missing_auth", {"auth_mode": "none"}),
                ("wrong_x_admin_token", {"auth_mode": "x-admin-token", "token": "wrong-admin-tok"}),
                ("wrong_bearer", {"auth_mode": "bearer", "token": "wrong-bearer-tok"}),
            ]:
                with self.subTest(case=label):
                    res = ctx.get("/admin-api/overview", **kwargs)
                    self.assertEqual(res.status, 401, msg=res.text)
                    ctx.assert_admin_headers(res)
                    for k in (*h.WAVE2_OVERVIEW_KEYS, *h.WAVE3_OVERVIEW_KEYS):
                        self.assertNotIn(k, res.json_data or {})
                    h.assert_no_secrets_leaked(res.text, [ctx.admin_token])

    def test_t2_r1_8_05_overview_rejects_query_token_and_proxy_rejects_malformed_url_spoof_host(self) -> None:
        """T2-R1.8-05: ?token= returns 400; aitown-serve.mjs rejects malformed % URL & ignores spoofed X-Forwarded-Host."""
        with h.E2EContext(start_proxy=(os.environ.get("AITOWN_BASE_URL", "").strip() == "")) as ctx:
            r1 = ctx.get("/admin-api/overview", query_token="secret-in-qs")
            self.assertEqual(r1.status, 400, msg=r1.text)
            ctx.assert_admin_headers(r1)
            self.assertIn("query", str(r1.json_data.get("error", "")).lower())

            r2 = ctx.request("GET", "/admin-api/overview?admin_token=secret-in-qs", auth_mode="none")
            self.assertEqual(r2.status, 400, msg=r2.text)
            ctx.assert_admin_headers(r2)

            # Malformed percent-encoding & spoofed X-Forwarded-Host against aitown-serve.mjs
            serve_text = (h.REPO_ROOT / "deploy" / "aitown-serve.mjs").read_text(encoding="utf-8")
            has_uri_guard = "URIError" in serve_text or bool(
                re.search(r"try\s*\{[^{}]*decodeURIComponent\([^)]*\)[^{}]*\}\s*catch\b", serve_text)
            )
            has_origin_guard = "x-forwarded-host" not in serve_text.lower()
            bad_pct = ctx.get("/bad%ZZpath", auth_mode="none")
            og_spoof = ctx.get(
                "/og-card/110.svg",
                headers={"X-Forwarded-Host": "evil.attacker.test"},
                auth_mode="none",
            )
            if ctx.strict_repo or ctx.mode == "live" or has_uri_guard:
                self.assertEqual(bad_pct.status, 400, msg=bad_pct.text)
            else:
                self.assertIn(bad_pct.status, (400, 500))
            if ctx.strict_repo or ctx.mode == "live" or has_origin_guard:
                self.assertNotIn("evil.attacker.test", og_spoof.text)
            else:
                self.assertEqual(og_spoof.status, 200)

    def test_t2_r1_8_06_telemetry_get_invalid_since_ms_and_extreme_limit(self) -> None:
        """T2-R1.8-06: Invalid sinceMs & extreme limit=10000/-5 are clamped or rejected with 400 safely."""
        with h.E2EContext() as ctx:
            bad_since = ctx.get("/admin-api/llm/telemetry?sinceMs=not-a-number&limit=10000")
            self.assertIn(bad_since.status, (200, 400))
            ctx.assert_admin_headers(bad_since)

            huge_lim = ctx.get("/admin-api/llm/telemetry?limit=10000")
            self.assertEqual(huge_lim.status, 200)
            ctx.assert_admin_headers(huge_lim)
            self.assertLessEqual(len(huge_lim.json_data["items"]), 500)

            neg_lim = ctx.get("/admin-api/llm/telemetry?limit=-5")
            self.assertIn(neg_lim.status, (200, 400))
            ctx.assert_admin_headers(neg_lim)

            health = ctx.get("/admin-api/health")
            self.assertEqual(health.status, 200)


if __name__ == "__main__":
    unittest.main()
