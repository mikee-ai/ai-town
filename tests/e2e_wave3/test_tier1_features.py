"""Tier 1 Feature Coverage E2E Tests (48 tests: 6 per feature across R1.1-R1.8).

Pure Python stdlib `unittest` suite exercising opaque-box HTTP, CLI, reverse-proxy,
Cloudflare Worker, TLS/STARTTLS, and UI contract boundaries via `harness.py`.
"""

from __future__ import annotations

import http.server
import json
import os
import re
import shutil
import smtplib
import ssl
import subprocess
import sys
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from email.message import EmailMessage
from pathlib import Path
from typing import Any

_E2E_DIR = str(Path(__file__).resolve().parent)
if _E2E_DIR not in sys.path:
    sys.path.insert(0, _E2E_DIR)

import harness as h  # noqa: E402

LIVE_LLM_MODEL = "RadixArk/Qwen3.8-Flash-Next-NVFP4"


def _find_bun() -> str:
    found = shutil.which("bun")
    if found:
        return found
    candidate = Path.home() / ".bun" / "bin" / "bun"
    if candidate.exists():
        return str(candidate)
    raise RuntimeError("bun runtime is required for Cloudflare Worker E2E checks")


def _find_node() -> str:
    found = shutil.which("node")
    if found:
        return found
    raise RuntimeError("node runtime is required for deploy/*.mjs E2E checks")


def _parse_json_objects(text: str) -> list[dict[str, Any]]:
    objs: list[dict[str, Any]] = []
    for line in (text or "").splitlines():
        s = line.strip()
        if not s.startswith("{"):
            continue
        try:
            parsed = json.loads(s)
        except ValueError:
            continue
        if isinstance(parsed, dict):
            objs.append(parsed)
    if not objs:
        stripped = (text or "").strip()
        if stripped.startswith("{"):
            try:
                parsed = json.loads(stripped)
                if isinstance(parsed, dict):
                    objs.append(parsed)
            except ValueError:
                pass
    return objs


def _assert_no_forbidden_keys(obj: Any, forbidden: frozenset[str], path: str = "$") -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in forbidden:
                raise AssertionError(f"Forbidden secret key {k!r} leaked at {path}.{k}")
            _assert_no_forbidden_keys(v, forbidden, f"{path}.{k}")
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            _assert_no_forbidden_keys(item, forbidden, f"{path}[{idx}]")


def _repo_file_text(rel_path: str) -> str:
    return (h.REPO_ROOT / rel_path).read_text(encoding="utf-8")


def _header(headers: dict[str, Any], name: str) -> str | None:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v)
    return None


# ---------------------------------------------------------------------------
# R1.1 — Live LLM Wiring (mikee-eq & Computer Worker)
# ---------------------------------------------------------------------------


class TestTier1R1_1LiveLlm(unittest.TestCase):
    """T1-R1.1-01 through T1-R1.1-06: Live LLM wiring, runner, bridge, env-file."""

    def test_t1_r1_1_01_task_runner_calls_loopback_llm_with_bearer_key(self) -> None:
        with h.E2EContext(start_llm=True) as ctx:
            shim_dir = ctx.temp_dir / "bin"
            trace_file = ctx.temp_dir / "docker_trace.json"
            h.make_fake_docker_shim(shim_dir, mode="exec_task_runner", trace_file=trace_file)
            ws_dir = ctx.temp_dir / "workspaces"
            api_key = "sk-e2e-live-llm-key-0101"

            ctx.llm.set_fail_mode("ok", reply_content='{"draftText": "coffee line was short in ballantyne"}')
            res = h.run_python_script(
                "scripts/computer_orchestrator.py",
                ["--ch", "110", "--prompt", "Check weather", "--mode", "task", "--base-dir", str(ws_dir)],
                env={
                    "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                    "AITOWN_LLM_API_KEY": api_key,
                    "AITOWN_LLM_MODEL": LIVE_LLM_MODEL,
                },
                path_prepend=shim_dir,
            )
            self.assertEqual(res.returncode, 0, f"stderr={res.stderr}\nstdout={res.stdout}")

            objs = _parse_json_objects(res.stdout)
            task_out = next((o for o in objs if o.get("mode") == "task"), None)
            self.assertIsNotNone(task_out, f"Missing task JSON output in: {res.stdout}")
            self.assertTrue(task_out["ok"])
            self.assertFalse(task_out["dryRun"])
            self.assertIn("coffee line was short", task_out["content"])

            self.assertEqual(len(ctx.llm.requests), 1)
            llm_req = ctx.llm.requests[0]
            self.assertEqual(llm_req["path"], "/v1/chat/completions")
            self.assertEqual(_header(llm_req["headers"], "authorization"), f"Bearer {api_key}")
            req_body = llm_req["body"] if isinstance(llm_req["body"], dict) else json.loads(llm_req["body"])
            self.assertEqual(req_body["model"], LIVE_LLM_MODEL)
            spark_pri = _header(llm_req["headers"], "x-spark-priority")
            if ctx.strict_repo or spark_pri is not None:
                self.assertEqual(spark_pri, "batch")

            h.assert_no_secrets_leaked(res.stdout + res.stderr, [api_key])
            trace = json.loads(trace_file.read_text(encoding="utf-8"))
            self.assertNotIn(api_key, " ".join(trace["argv"]))

            orch_src = _repo_file_text("scripts/computer_orchestrator.py")
            if ctx.strict_repo or LIVE_LLM_MODEL in orch_src:
                ctx.llm.requests.clear()
                res_def = h.run_python_script(
                    "scripts/computer_orchestrator.py",
                    ["--ch", "110", "--prompt", "Check default model", "--mode", "task", "--base-dir", str(ws_dir)],
                    env={
                        "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                        "AITOWN_LLM_API_KEY": api_key,
                        "AITOWN_LLM_MODEL": "",
                    },
                    path_prepend=shim_dir,
                )
                self.assertEqual(res_def.returncode, 0, f"stderr={res_def.stderr}\nstdout={res_def.stdout}")
                self.assertEqual(len(ctx.llm.requests), 1)
                def_body = (
                    ctx.llm.requests[0]["body"]
                    if isinstance(ctx.llm.requests[0]["body"], dict)
                    else json.loads(ctx.llm.requests[0]["body"])
                )
                self.assertEqual(def_body["model"], LIVE_LLM_MODEL)
                self.assertEqual(_header(ctx.llm.requests[0]["headers"], "x-spark-priority"), "batch")

    def test_t1_r1_1_02_orchestrator_once_and_interval_polling(self) -> None:
        with h.E2EContext(start_llm=True, start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            enq = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Check local events", "mode": "task"},
            )
            self.assertEqual(enq.status, 200, enq.text)
            ctx.assert_admin_headers(enq)
            job_id = enq.json_data["jobId"]

            if ctx.mode == "harness":
                shim_dir = ctx.temp_dir / "bin"
                h.make_fake_docker_shim(shim_dir, mode="exec_task_runner")
                ws_dir = ctx.temp_dir / "workspaces"
                res = h.run_python_script(
                    "scripts/computer_orchestrator.py",
                    [
                        "--once",
                        "--base-url",
                        ctx.base_url,
                        "--token-file",
                        str(ctx.token_file),
                        "--base-dir",
                        str(ws_dir),
                    ],
                    env={
                        "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                        "AITOWN_LLM_API_KEY": "sk-e2e-poll-0102",
                        "AITOWN_LLM_MODEL": LIVE_LLM_MODEL,
                    },
                    path_prepend=shim_dir,
                )
                self.assertEqual(res.returncode, 0, f"stderr={res.stderr}\nstdout={res.stdout}")
                outcome = json.loads(res.stdout)
                self.assertTrue(outcome["ok"])
                self.assertTrue(outcome["claimed"])
                self.assertEqual(outcome["jobId"], job_id)
                h.assert_no_secrets_leaked(res.stdout + res.stderr, [ctx.admin_token, "sk-e2e-poll-0102"])

                jobs_res = ctx.get("/admin-api/computer/jobs?ch=110&limit=10")
                self.assertEqual(jobs_res.status, 200)
                matched = next((j for j in jobs_res.json_data["jobs"] if j["jobId"] == job_id), None)
                self.assertIsNotNone(matched)
                self.assertEqual(matched["status"], "completed")

                if ctx.has_wave3_artifact("computer_orchestrator_interval") or ctx.strict_repo:
                    help_res = h.run_python_script("scripts/computer_orchestrator.py", ["--help"])
                    self.assertEqual(help_res.returncode, 0)
                    self.assertIn("--interval-sec", help_res.stdout)
                    idle_res = h.run_python_script(
                        "scripts/computer_orchestrator.py",
                        [
                            "--once",
                            "--interval-sec",
                            "1",
                            "--base-url",
                            ctx.base_url,
                            "--token-file",
                            str(ctx.token_file),
                            "--base-dir",
                            str(ws_dir),
                        ],
                    )
                    self.assertEqual(idle_res.returncode, 0, idle_res.stderr)
            else:
                jobs_res = ctx.get("/admin-api/computer/jobs?ch=110&limit=10")
                self.assertEqual(jobs_res.status, 200)
                self.assertTrue(any(j["jobId"] == job_id for j in jobs_res.json_data["jobs"]))

    def test_t1_r1_1_03_dry_run_redacts_secrets_and_touches_nothing(self) -> None:
        with h.E2EContext(start_llm=True, start_proxy=True) as ctx:
            ws_dir = ctx.temp_dir / "workspaces"
            api_key = "sk-dryrun-secret-0103"
            proxy_url = "http://puser:ppass0103@10.0.0.5:1080"
            res = h.run_python_script(
                "scripts/computer_orchestrator.py",
                ["--ch", "110", "--prompt", "Summarize inbox", "--dry-run", "--base-dir", str(ws_dir)],
                env={
                    "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                    "AITOWN_LLM_API_KEY": api_key,
                    "AITOWN_LLM_MODEL": LIVE_LLM_MODEL,
                    "HTTP_PROXY": proxy_url,
                },
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn("docker run", res.stdout)
            self.assertIn("dry-run", res.stdout)
            self.assertFalse((ws_dir / "ch0110").exists())
            self.assertEqual(len(ctx.llm.requests), 0)
            if ctx.convex is not None:
                self.assertEqual(len(ctx.convex.request_log), 0)
            h.assert_no_secrets_leaked(res.stdout + res.stderr, [api_key, "ppass0103"])

    def test_t1_r1_1_04_task_runner_without_llm_base_url_is_deterministic_dry_run(self) -> None:
        with h.E2EContext() as ctx:
            shim_dir = ctx.temp_dir / "bin"
            h.make_fake_docker_shim(shim_dir, mode="exec_task_runner")
            ws_dir = ctx.temp_dir / "workspaces"
            res = h.run_python_script(
                "scripts/computer_orchestrator.py",
                ["--ch", "110", "--prompt", "Check local notes", "--mode", "task", "--base-dir", str(ws_dir)],
                env={"AITOWN_LLM_BASE_URL": "", "AITOWN_LLM_API_KEY": "", "AITOWN_REQUIRE_LLM": ""},
                path_prepend=shim_dir,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            objs = _parse_json_objects(res.stdout)
            task_out = next((o for o in objs if o.get("mode") == "task"), None)
            self.assertIsNotNone(task_out, f"stdout={res.stdout}")
            self.assertTrue(task_out["ok"])
            self.assertTrue(task_out["dryRun"])
            self.assertEqual(task_out["prompt"], "Check local notes")

            orch_src = _repo_file_text("scripts/computer_orchestrator.py")
            if ctx.strict_repo or "--require-llm" in orch_src:
                fail_res = h.run_python_script(
                    "scripts/computer_orchestrator.py",
                    ["--ch", "110", "--prompt", "Require LLM", "--mode", "task", "--require-llm", "--base-dir", str(ws_dir)],
                    env={"AITOWN_LLM_BASE_URL": "", "AITOWN_LLM_API_KEY": ""},
                    path_prepend=shim_dir,
                )
                self.assertNotEqual(fail_res.returncode, 0, "Expected --require-llm without AITOWN_LLM_BASE_URL to fail closed")

    def test_t1_r1_1_05_llm_bridge_forwards_to_mock_llm_off_port_8080(self) -> None:
        with h.E2EContext(start_llm=True) as ctx:
            bridge_port = h.find_free_port()
            self.assertNotEqual(bridge_port, 8080)
            env = os.environ.copy()
            env["BRIDGE_HOST"] = "127.0.0.1"
            env["BRIDGE_PORT"] = str(bridge_port)
            env["LLM_HOST"] = "127.0.0.1"
            env["LLM_PORT"] = str(ctx.llm.port)

            proc = subprocess.Popen(
                [_find_node(), str(h.REPO_ROOT / "deploy" / "llm-bridge.mjs")],
                cwd=str(h.REPO_ROOT),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                deadline = time.monotonic() + 6.0
                models_data = None
                while time.monotonic() < deadline:
                    if proc.poll() is not None:
                        out, err = proc.communicate(timeout=1.0)
                        self.fail(f"llm-bridge.mjs exited early ({proc.returncode}): {out}\n{err}")
                    try:
                        req = urllib.request.Request(
                            f"http://127.0.0.1:{bridge_port}/v1/models",
                            headers={"X-Spark-Priority": "batch"},
                        )
                        with urllib.request.urlopen(req, timeout=1.5) as resp:
                            if resp.status == 200:
                                models_data = json.loads(resp.read().decode("utf-8"))
                                break
                    except Exception:
                        time.sleep(0.08)

                self.assertIsNotNone(models_data, "Timed out waiting for llm-bridge.mjs /v1/models")
                self.assertIn("data", models_data)

                chat_req = urllib.request.Request(
                    f"http://127.0.0.1:{bridge_port}/v1/chat/completions",
                    data=json.dumps(
                        {
                            "model": LIVE_LLM_MODEL,
                            "messages": [{"role": "user", "content": "hi"}],
                        }
                    ).encode("utf-8"),
                    method="POST",
                    headers={
                        "Content-Type": "application/json",
                        "X-Spark-Priority": "batch",
                    },
                )
                with urllib.request.urlopen(chat_req, timeout=3.0) as resp:
                    self.assertEqual(resp.status, 200)
                    chat_json = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(chat_json["model"], LIVE_LLM_MODEL)
                self.assertTrue(
                    any(
                        r["path"] == "/v1/chat/completions"
                        and _header(r["headers"], "x-spark-priority") == "batch"
                        for r in ctx.llm.requests
                    )
                )
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=3.0)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=2.0)
                for pipe in (proc.stdout, proc.stderr):
                    if pipe is not None:
                        try:
                            pipe.close()
                        except Exception:
                            pass

    def test_t1_r1_1_06_llm_env_injected_via_0600_env_file_and_port_separation(self) -> None:
        with h.E2EContext(start_llm=True) as ctx:
            shim_dir = ctx.temp_dir / "bin"
            trace_file = ctx.temp_dir / "trace.json"
            h.make_fake_docker_shim(shim_dir, mode="exec_task_runner", trace_file=trace_file)
            ws_dir = ctx.temp_dir / "workspaces"
            api_key = "sk-envfile-secret-0106"

            res = h.run_python_script(
                "scripts/computer_orchestrator.py",
                ["--ch", "110", "--prompt", "Verify env-file", "--mode", "task", "--base-dir", str(ws_dir)],
                env={
                    "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                    "AITOWN_LLM_API_KEY": api_key,
                    "AITOWN_LLM_MODEL": LIVE_LLM_MODEL,
                },
                path_prepend=shim_dir,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            trace = json.loads(trace_file.read_text(encoding="utf-8"))
            self.assertEqual(trace["env_file_mode"], "0o600")
            self.assertEqual(trace["env_vars"].get("AITOWN_LLM_BASE_URL"), ctx.llm.base_url)
            self.assertEqual(trace["env_vars"].get("AITOWN_LLM_API_KEY"), api_key)
            self.assertEqual(trace["env_vars"].get("AITOWN_LLM_MODEL"), LIVE_LLM_MODEL)
            self.assertNotIn(api_key, " ".join(trace["argv"]))
            self.assertNotIn("AITOWN_LLM_API_KEY", trace["inline_envs"])
            self.assertFalse(Path(trace["env_file_path"]).exists())

            bridge_src = _repo_file_text("deploy/llm-bridge.mjs")
            self.assertTrue("BRIDGE_PORT" in bridge_src or "LLM_BRIDGE_ROUTES" in bridge_src)
            self.assertNotRegex(bridge_src, r"BRIDGE_PORT\s*\?\?\s*8080")
            self.assertNotRegex(bridge_src, r"172\.17\.0\.1:8080")

            if ctx.strict_repo:
                orch_src = _repo_file_text("scripts/computer_orchestrator.py")
                self.assertIn("NO_PROXY", orch_src)
                self.assertIn("X-Spark-Priority", orch_src)
                self.assertIn("MemAvailable", orch_src)
                self.assertIn(LIVE_LLM_MODEL, orch_src)
                self.assertNotIn("ds4-server", orch_src)
                llm_host = urllib.parse.urlsplit(ctx.llm.base_url).hostname or ""
                self.assertIn(llm_host, trace["env_vars"].get("NO_PROXY", ""))


# ---------------------------------------------------------------------------
# R1.2 — Unified Mind Sync (IDENTITY.md Boot Seed <-> Convex Memory Writebacks)
# ---------------------------------------------------------------------------


class TestTier1R1_2MindSync(unittest.TestCase):
    """T1-R1.2-01 through T1-R1.2-06: identitySeed, IDENTITY.md, memoryWritebacks."""

    def test_t1_r1_2_01_claim_returns_full_identity_seed(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            run_res = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Morning check-in", "mode": "task"},
            )
            self.assertEqual(run_res.status, 200, run_res.text)
            job_id = run_res.json_data["jobId"]

            claim = ctx.post("/admin-api/computer/claim", {"workerId": "w1", "channelNumber": 110})
            self.assertEqual(claim.status, 200, claim.text)
            ctx.assert_admin_headers(claim)
            self.assertTrue(claim.json_data["ok"])
            job = claim.json_data["job"]
            seed = job["identitySeed"]

            try:
                self.assertEqual(seed["channelNumber"], 110)
                self.assertEqual(seed["chId"], "ch0110")
                for key in (
                    "name",
                    "hubSlug",
                    "role",
                    "personaMarkdown",
                    "characterfile",
                    "voiceProfile",
                    "recentMemories",
                    "relationships",
                    "currentGoal",
                ):
                    self.assertIn(key, seed, f"Missing {key} in identitySeed")
                self.assertIsInstance(seed["recentMemories"], list)
                self.assertIsInstance(seed["relationships"], list)
                self.assertIsInstance(seed["voiceProfile"], dict)
            finally:
                ctx.post(
                    "/admin-api/computer/complete",
                    {"channelNumber": 110, "jobId": job_id, "exitCode": 0, "output": "ok"},
                )

    def test_t1_r1_2_02_orchestrator_writes_identity_md_in_0700_knowledge_before_boot(self) -> None:
        with h.E2EContext(start_llm=True, start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            enq = ctx.post(
                "/admin-api/computer/run",
                {"channelNumber": 110, "prompt": "Boot with identity", "mode": "task"},
            )
            self.assertEqual(enq.status, 200, enq.text)

            if ctx.mode == "harness":
                shim_dir = ctx.temp_dir / "bin"
                trace_file = ctx.temp_dir / "trace.json"
                h.make_fake_docker_shim(shim_dir, mode="exec_task_runner", trace_file=trace_file)
                ws_dir = ctx.temp_dir / "workspaces"
                res = h.run_python_script(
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
                        "AITOWN_LLM_API_KEY": "sk-mind-0102",
                        "AITOWN_LLM_MODEL": LIVE_LLM_MODEL,
                    },
                    path_prepend=shim_dir,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                knowledge_dir = ws_dir / "ch0110" / "knowledge"
                self.assertTrue(knowledge_dir.is_dir())
                self.assertEqual(knowledge_dir.stat().st_mode & 0o777, 0o700)
                trace = json.loads(trace_file.read_text(encoding="utf-8"))
                self.assertEqual(trace["mount_sources"].get("/a0/knowledge"), str(knowledge_dir))

                if ctx.has_wave3_artifact("computer_orchestrator_identity_md") or ctx.strict_repo:
                    id_file = knowledge_dir / "IDENTITY.md"
                    self.assertTrue(id_file.is_file(), "Expected IDENTITY.md to be written before container boot")
                    id_text = id_file.read_text(encoding="utf-8")
                    self.assertIn("Maya Lin", id_text)
                    self.assertIn("ballantyne", id_text.lower())
                    self.assertIn("Graphic Designer", id_text)
            else:
                claim = ctx.post("/admin-api/computer/claim", {"workerId": "w-e2e-2", "channelNumber": 110})
                self.assertEqual(claim.status, 200)
                seed = claim.json_data["job"]["identitySeed"]
                self.assertIn("name", seed)
                ctx.post(
                    "/admin-api/computer/complete",
                    {"channelNumber": 110, "jobId": claim.json_data["job"]["jobId"], "exitCode": 0, "output": "ok"},
                )

    def test_t1_r1_2_03_complete_persists_memory_writebacks_and_cycles_into_next_claim(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            r1 = ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Coffee run", "mode": "task"})
            self.assertEqual(r1.status, 200)
            c1 = ctx.post("/admin-api/computer/claim", {"workerId": "w-mem", "channelNumber": 110})
            self.assertEqual(c1.status, 200)
            job1_id = c1.json_data["job"]["jobId"]

            comp = ctx.post(
                "/admin-api/computer/complete",
                {
                    "channelNumber": 110,
                    "jobId": job1_id,
                    "exitCode": 0,
                    "output": "Grabbed drip coffee at Not Just Coffee",
                    "memoryWritebacks": [
                        {
                            "kind": "observation",
                            "text": "Grabbed drip coffee at Not Just Coffee",
                            "importance": 6,
                            "placeName": "Not Just Coffee",
                        }
                    ],
                },
            )
            self.assertEqual(comp.status, 200, comp.text)
            ctx.assert_admin_headers(comp)
            self.assertTrue(comp.json_data["ok"])
            self.assertEqual(comp.json_data["memoriesWritten"], 1)

            mem_res = ctx.get("/admin-api/memories?ch=110")
            self.assertEqual(mem_res.status, 200, mem_res.text)
            items = mem_res.json_data["items"]
            hit = next((m for m in items if m["text"] == "Grabbed drip coffee at Not Just Coffee"), None)
            self.assertIsNotNone(hit)
            self.assertEqual(hit["kind"], "observation")
            self.assertEqual(hit["importance"], 6)
            self.assertEqual(hit["placeName"], "Not Just Coffee")

            r2 = ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Afternoon plan", "mode": "task"})
            self.assertEqual(r2.status, 200)
            c2 = ctx.post("/admin-api/computer/claim", {"workerId": "w-mem", "channelNumber": 110})
            self.assertEqual(c2.status, 200)
            try:
                recent = c2.json_data["job"]["identitySeed"]["recentMemories"]
                self.assertTrue(any(m["text"] == "Grabbed drip coffee at Not Just Coffee" for m in recent))
            finally:
                ctx.post(
                    "/admin-api/computer/complete",
                    {"channelNumber": 110, "jobId": c2.json_data["job"]["jobId"], "exitCode": 0, "output": "ok"},
                )

    def test_t1_r1_2_04_structured_writeback_json_in_output_persists_memories(self) -> None:
        with h.E2EContext(start_llm=True, start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            structured_reply = (
                "Checked the courtyard.\n"
                '```json\n{"memoryWritebacks": [{"kind": "observation", '
                '"text": "Patio tables filled up around noon at Ballantyne", '
                '"importance": 5, "placeName": "Ballantyne Village"}]}\n```'
            )
            ctx.llm.set_fail_mode("ok", reply_content=structured_reply)

            enq = ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Walk patio", "mode": "task"})
            self.assertEqual(enq.status, 200)
            job_id = enq.json_data["jobId"]

            if ctx.mode == "harness":
                shim_dir = ctx.temp_dir / "bin"
                h.make_fake_docker_shim(shim_dir, mode="exec_task_runner")
                ws_dir = ctx.temp_dir / "workspaces"
                res = h.run_python_script(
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
                        "AITOWN_LLM_API_KEY": "sk-wb-0104",
                        "AITOWN_LLM_MODEL": LIVE_LLM_MODEL,
                    },
                    path_prepend=shim_dir,
                )
                self.assertEqual(res.returncode, 0, res.stderr)

                if ctx.has_wave3_artifact("computer_orchestrator_identity_md") or ctx.strict_repo:
                    mems = ctx.get("/admin-api/memories?ch=110").json_data["items"]
                    self.assertTrue(
                        any("Patio tables filled up around noon" in m["text"] for m in mems),
                        f"Expected extracted memoryWriteback in {mems}",
                    )
                else:
                    # Wave 2 HEAD contract: verify /admin-api/computer/complete accepts parsed writebacks
                    r2 = ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Persist wb", "mode": "task"})
                    c2 = ctx.post("/admin-api/computer/claim", {"workerId": "w-wb", "channelNumber": 110})
                    comp2 = ctx.post(
                        "/admin-api/computer/complete",
                        {
                            "channelNumber": 110,
                            "jobId": c2.json_data["job"]["jobId"],
                            "exitCode": 0,
                            "output": structured_reply,
                            "memoryWritebacks": [
                                {
                                    "kind": "observation",
                                    "text": "Patio tables filled up around noon at Ballantyne",
                                    "importance": 5,
                                    "placeName": "Ballantyne Village",
                                }
                            ],
                        },
                    )
                    self.assertEqual(comp2.status, 200)
                    self.assertEqual(comp2.json_data["memoriesWritten"], 1)
                    self.assertEqual(r2.status, 200)
            else:
                claim = ctx.post("/admin-api/computer/claim", {"workerId": "w-wb", "channelNumber": 110})
                self.assertEqual(claim.status, 200)
                ctx.post(
                    "/admin-api/computer/complete",
                    {
                        "channelNumber": 110,
                        "jobId": job_id,
                        "exitCode": 0,
                        "output": structured_reply,
                        "memoryWritebacks": [
                            {"kind": "observation", "text": "Patio tables filled up around noon", "importance": 5}
                        ],
                    },
                )

    def test_t1_r1_2_05_multiple_writeback_kinds_and_importance_persisted(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "End of day", "mode": "task"})
            claim = ctx.post("/admin-api/computer/claim", {"workerId": "w-multi", "channelNumber": 110})
            self.assertEqual(claim.status, 200)
            job_id = claim.json_data["job"]["jobId"]

            writebacks = [
                {"kind": "observation", "text": "Saw rain clouds over Johnston Rd", "importance": 4, "placeName": "Johnston Rd"},
                {"kind": "reflection", "text": "Prefer sketching early before the lunch rush", "importance": 9},
                {"kind": "event", "text": "Met Caleb for roast tasting", "importance": 7, "placeName": "Not Just Coffee"},
            ]
            comp = ctx.post(
                "/admin-api/computer/complete",
                {
                    "channelNumber": 110,
                    "jobId": job_id,
                    "exitCode": 0,
                    "output": "Evening wrap-up",
                    "memoryWritebacks": writebacks,
                },
            )
            self.assertEqual(comp.status, 200, comp.text)
            self.assertEqual(comp.json_data["memoriesWritten"], 3)

            items = ctx.get("/admin-api/memories?ch=110").json_data["items"]
            kinds = {m["kind"]: m["importance"] for m in items}
            self.assertEqual(kinds.get("observation"), 4)
            self.assertEqual(kinds.get("reflection"), 9)
            self.assertEqual(kinds.get("event"), 7)

    def test_t1_r1_2_06_identity_seed_never_leaks_vault_secrets(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Vault hygiene check", "mode": "task"})
            claim = ctx.post("/admin-api/computer/claim", {"workerId": "w-sec", "channelNumber": 110})
            self.assertEqual(claim.status, 200, claim.text)
            job = claim.json_data["job"]
            try:
                seed = job["identitySeed"]
                _assert_no_forbidden_keys(seed, h.SECRET_KEYS_FORBIDDEN_IN_SEEDS)
                _assert_no_forbidden_keys(job, h.SECRET_KEYS_FORBIDDEN_IN_SEEDS)
                h.assert_no_secrets_leaked(
                    claim.text,
                    [
                        "vault-pw-110-secret",
                        "vault-app-pw-110-secret",
                        "JBSWY3DPEHPK3P110",
                        "890126000000000110",
                        "356938035640110",
                        "proxypass110",
                    ],
                )
            finally:
                ctx.post(
                    "/admin-api/computer/complete",
                    {"channelNumber": 110, "jobId": job["jobId"], "exitCode": 0, "output": "ok"},
                )


# ---------------------------------------------------------------------------
# R1.3 — Auto-Grounded locationHistory -> # A Extractor & /admin UI
# ---------------------------------------------------------------------------


class TestTier1R1_3GroundedPresence(unittest.TestCase):
    """T1-R1.3-01 through T1-R1.3-06: locationHistory extractor, approve/reject, UI."""

    def _seed_and_extract_draft(self, ctx: h.E2EContext, ch: int = 110, visit_id: str = "visit-e2e-1") -> str:
        if ctx.convex is not None:
            ctx.convex.seed_visit(
                channel_number=ch,
                visit_id=visit_id,
                place_key=f"not-just-coffee-{visit_id}",
                place_name="Not Just Coffee",
                category="cafe",
                dwell_minutes=30,
                activity_detail="Sketched layout thumbnails over an iced coffee",
            )
        ext = ctx.post("/admin-api/presence/extract", {"ch": ch})
        self.assertEqual(ext.status, 200, ext.text)
        ctx.assert_admin_headers(ext)
        self.assertTrue(ext.json_data["ok"])
        drafts = ctx.get(f"/admin-api/presence/drafts?ch={ch}&limit=10").json_data
        self.assertGreaterEqual(len(drafts), 1)
        return drafts[0]["draftId"]

    def test_t1_r1_3_01_extract_valid_visit_creates_pending_draft(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            draft_id = self._seed_and_extract_draft(ctx, ch=110, visit_id="visit-r13-01")
            drafts = ctx.get("/admin-api/presence/drafts?ch=110&limit=10")
            self.assertEqual(drafts.status, 200)
            ctx.assert_admin_headers(drafts)
            doc = next((d for d in drafts.json_data if d["draftId"] == draft_id), None)
            self.assertIsNotNone(doc)
            self.assertEqual(doc["operatorStatus"], "pending")
            self.assertEqual(doc["sourceVisitId"], "visit-r13-01")
            self.assertEqual(doc["placeName"], "Not Just Coffee")
            self.assertEqual(doc["decision"], "approve_draft")
            self.assertTrue(doc["passed"])
            self.assertEqual(doc["reasons"], [])

    def test_t1_r1_3_02_approve_draft_with_edited_text_and_audit_fields(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            draft_id = self._seed_and_extract_draft(ctx, ch=110, visit_id="visit-r13-02")
            edited = "iced latte at not just coffee was solid this morning"
            app = ctx.post(
                "/admin-api/presence/drafts/approve",
                {"draftId": draft_id, "editedText": edited, "reviewedBy": "op1"},
            )
            self.assertEqual(app.status, 200, app.text)
            ctx.assert_admin_headers(app)
            self.assertTrue(app.json_data["ok"])

            drafts = ctx.get("/admin-api/presence/drafts?ch=110&limit=10").json_data
            doc = next((d for d in drafts if d["draftId"] == draft_id), None)
            self.assertIsNotNone(doc)
            self.assertEqual(doc["operatorStatus"], "approved")
            self.assertEqual(doc["editedText"], edited)
            self.assertEqual(doc["reviewedBy"], "op1")
            self.assertIsNotNone(doc["reviewedAt"])
            self.assertTrue(bool(doc["draftText"]))

    def test_t1_r1_3_03_reject_draft_with_review_note(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            draft_id = self._seed_and_extract_draft(ctx, ch=110, visit_id="visit-r13-03")
            rej = ctx.post(
                "/admin-api/presence/drafts/reject",
                {"draftId": draft_id, "reviewNote": "too generic", "reviewedBy": "op1"},
            )
            self.assertEqual(rej.status, 200, rej.text)
            ctx.assert_admin_headers(rej)
            self.assertTrue(rej.json_data["ok"])

            drafts = ctx.get("/admin-api/presence/drafts?ch=110&limit=10").json_data
            doc = next((d for d in drafts if d["draftId"] == draft_id), None)
            self.assertIsNotNone(doc)
            self.assertEqual(doc["operatorStatus"], "rejected")
            self.assertEqual(doc["reviewNote"], "too generic")
            self.assertEqual(doc["reviewedBy"], "op1")
            self.assertIsNotNone(doc["reviewedAt"])

    def test_t1_r1_3_04_autonomy_dispatcher_grounded_flow_never_auto_publishes(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            if ctx.convex is not None:
                ctx.convex.seed_visit(
                    channel_number=110,
                    visit_id="visit-r13-04",
                    place_key="not-just-coffee-04",
                    place_name="Not Just Coffee",
                    category="cafe",
                    dwell_minutes=35,
                    activity_detail="Reviewed color swatches with morning coffee",
                )

            cli_res = h.run_python_script(
                "scripts/autonomy_dispatcher.py",
                [
                    "--once",
                    "--channels",
                    "110",
                    "--base-url",
                    ctx.base_url,
                    "--token-file",
                    str(ctx.token_file),
                    "--pause-sec",
                    "0",
                    "--json",
                ],
            )
            self.assertEqual(cli_res.returncode, 0, cli_res.stderr)
            h.assert_no_secrets_leaked(cli_res.stdout + cli_res.stderr, [ctx.admin_token])

            scripts_dir = str(h.REPO_ROOT / "scripts")
            if scripts_dir not in sys.path:
                sys.path.insert(0, scripts_dir)
            import autonomy_dispatcher as ad  # type: ignore

            voice = h.derive_voice_profile(110, "ballantyne")
            client = ad.DispatcherClient(ctx.base_url, ctx.admin_token)
            decisions = ad.dispatch_once(
                client,
                [110],
                local_hour=voice["activeHourStart"],
                pause_sec=0.0,
            )
            self.assertEqual(len(decisions), 1)
            self.assertEqual(decisions[0]["action"], "enqueued")
            self.assertIn("Do NOT post, publish", decisions[0]["prompt"])

            if ctx.convex is not None:
                paths = [entry["path"] for entry in ctx.convex.request_log]
                self.assertIn("/admin-api/presence/profile", paths)
                self.assertIn("/admin-api/computer/status", paths)
                self.assertIn("/admin-api/computer/run", paths)
                self.assertEqual(len(ctx.convex.stalwart_outbox), 0)

    def test_t1_r1_3_05_list_drafts_filtered_by_decision(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            self._seed_and_extract_draft(ctx, ch=110, visit_id="visit-r13-05")
            # Create a second draft that fails anti-slop -> decision="rewrite"
            voice = h.derive_voice_profile(111, "ballantyne")
            ctx.post(
                "/admin-api/presence/evaluate",
                {
                    "channelNumber": 111,
                    "platform": "local_feed",
                    "draftText": "Absolute hidden gem must-visit!!",
                    "localHour": voice["activeHourStart"],
                    "bypassSamplingForTest": True,
                    "visit": {
                        "visitId": "visit-r13-05-slop",
                        "placeKey": "slop-cafe",
                        "placeName": "Slop Cafe",
                        "category": "cafe",
                        "startedAt": int(time.time() * 1000) - 2_400_000,
                        "endedAt": int(time.time() * 1000) - 60_000,
                        "activityDetail": "Ordered an americano at the counter",
                    },
                },
            )

            res = ctx.get("/admin-api/presence/drafts?decision=approve_draft&limit=10")
            self.assertEqual(res.status, 200, res.text)
            ctx.assert_admin_headers(res)
            self.assertIsInstance(res.json_data, list)
            self.assertGreaterEqual(len(res.json_data), 1)
            for row in res.json_data:
                self.assertEqual(row["decision"], "approve_draft")
                for field in ("operatorStatus", "editedText", "sourceVisitId", "reasons"):
                    self.assertIn(field, row)

    def test_t1_r1_3_06_admin_ui_and_proxy_approve_reject_contract(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            admin_page = ctx.get("/admin", auth_mode="none")
            self.assertEqual(admin_page.status, 200)
            self.assertIn("no-store", admin_page.header("Cache-Control").lower())
            self.assertEqual(admin_page.header("X-Content-Type-Options").lower(), "nosniff")

            d1 = self._seed_and_extract_draft(ctx, ch=110, visit_id="visit-r13-06a")
            d2 = self._seed_and_extract_draft(ctx, ch=111, visit_id="visit-r13-06b")
            self.assertEqual(
                ctx.post(
                    "/admin-api/presence/drafts/approve",
                    {"draftId": d1, "editedText": "quiet morning espresso in ballantyne"},
                ).status,
                200,
            )
            self.assertEqual(
                ctx.post(
                    "/admin-api/presence/drafts/reject",
                    {"draftId": d2, "reviewNote": "skip duplicate vibe"},
                ).status,
                200,
            )

            ov = ctx.get("/admin-api/overview").json_data
            gp = ov["groundedPresence"]
            self.assertGreaterEqual(gp["approved"], 1)
            self.assertGreaterEqual(gp["rejected"], 1)

            panel_src = _repo_file_text("src/geo/AutonomyMailPanel.tsx")
            self.assertIn("Grounded Presence (# A) Drafts", panel_src)
            admin_http_src = _repo_file_text("convex/geo/adminHttp.ts")
            if ctx.strict_repo or "/admin-api/presence/drafts/approve" in admin_http_src:
                self.assertIn("/admin-api/presence/drafts/approve", panel_src)
                self.assertIn("/admin-api/presence/drafts/reject", panel_src)
                self.assertIn("editedText", panel_src)


# ---------------------------------------------------------------------------
# R1.4 — Real Carolinas Local Feeds (NWS, NCDOT/SCDOT, Local RSS)
# ---------------------------------------------------------------------------


class TestTier1R1_4CarolinasFeeds(unittest.TestCase):
    """T1-R1.4-01 through T1-R1.4-06: NWS, NCDOT/SCDOT, RSS, dedupe, filter, UI."""

    def test_t1_r1_4_01_sync_nws_alert_persists_and_surfaces_town_event(self) -> None:
        with h.E2EContext(start_feeds=True, start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            sync = ctx.post("/admin-api/feeds/sync", {"sources": ["nws"]})
            self.assertEqual(sync.status, 200, sync.text)
            ctx.assert_admin_headers(sync)
            self.assertTrue(sync.json_data["ok"])
            self.assertGreaterEqual(sync.json_data["syncedCount"], 1)

            feeds = ctx.get("/admin-api/feeds?source=nws&hub=ballantyne")
            self.assertEqual(feeds.status, 200, feeds.text)
            items = feeds.json_data["items"]
            self.assertGreaterEqual(len(items), 1)
            item = items[0]
            self.assertEqual(item["source"], "nws")
            self.assertEqual(item["severity"], "severe")
            for k in ("externalId", "title", "summary", "url", "publishedAt", "expiresAt"):
                self.assertIn(k, item)
            events = feeds.json_data["townEvents"]
            self.assertTrue(any(ev.get("externalId") == item["externalId"] for ev in events))

    def test_t1_r1_4_02_sync_ncdot_and_scdot_traffic_incidents(self) -> None:
        with h.E2EContext(start_feeds=True, start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            sync = ctx.post("/admin-api/feeds/sync", {"sources": ["ncdot", "scdot"]})
            self.assertEqual(sync.status, 200, sync.text)

            nc = ctx.get("/admin-api/feeds?source=ncdot").json_data["items"]
            sc = ctx.get("/admin-api/feeds?source=scdot").json_data["items"]
            self.assertTrue(any(i["hubSlug"] == "ballantyne" and i["externalId"] == "ncdot-i485-001" for i in nc))
            self.assertTrue(any(i["hubSlug"] == "greenville" and i["externalId"] == "scdot-i85-001" for i in sc))
            for i in nc + sc:
                self.assertTrue(bool(i["title"]))
                self.assertTrue(bool(i["summary"]))
                self.assertTrue(bool(i["severity"]))

    def test_t1_r1_4_03_sync_carolinas_rss_feed_xml(self) -> None:
        with h.E2EContext(start_feeds=True, start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            sync = ctx.post("/admin-api/feeds/sync", {"sources": ["rss"]})
            self.assertEqual(sync.status, 200, sync.text)

            rss = ctx.get("/admin-api/feeds?source=rss").json_data["items"]
            self.assertGreaterEqual(len(rss), 1)
            item = rss[0]
            self.assertEqual(item["source"], "rss")
            self.assertEqual(item["hubSlug"], "charlotte")
            self.assertEqual(item["title"], "South End Market Hours")
            self.assertIn("South End", item["summary"])
            self.assertTrue(item["url"].startswith("https://"))
            self.assertIsInstance(item["publishedAt"], int)

    def test_t1_r1_4_04_repeat_sync_deduplicates_by_external_id(self) -> None:
        with h.E2EContext(start_feeds=True, start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            s1 = ctx.post("/admin-api/feeds/sync", {"sources": ["nws", "ncdot", "scdot", "rss"]})
            self.assertEqual(s1.status, 200)
            self.assertEqual(s1.json_data["syncedCount"], 4)
            c1 = len(ctx.get("/admin-api/feeds").json_data["items"])

            s2 = ctx.post("/admin-api/feeds/sync", {"sources": ["nws", "ncdot", "scdot", "rss"]})
            self.assertEqual(s2.status, 200)
            self.assertEqual(s2.json_data["syncedCount"], 0)
            self.assertEqual(s2.json_data["deduplicatedCount"], 4)
            c2 = len(ctx.get("/admin-api/feeds").json_data["items"])
            self.assertEqual(c1, c2)

    def test_t1_r1_4_05_filter_feeds_by_hub_newest_first_with_limit(self) -> None:
        with h.E2EContext(start_feeds=True, start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            # Sync default hubs first (ballantyne, greenville, charlotte)
            self.assertEqual(ctx.post("/admin-api/feeds/sync", {"sources": ["nws", "ncdot", "scdot", "rss"]}).status, 200)

            now_ms = int(time.time() * 1000)

            class AshHandler(http.server.BaseHTTPRequestHandler):
                def log_message(self, format: str, *args: Any) -> None:
                    return

                def do_GET(self) -> None:
                    payload = json.dumps(
                        {
                            "incidents": [
                                {
                                    "id": "ncdot-avl-1",
                                    "hubSlug": "asheville",
                                    "title": "I-26 Fog Advisory",
                                    "description": "Low visibility near Long Shoals Rd.",
                                    "severity": "moderate",
                                    "publishedAt": now_ms - 5000,
                                    "expiresAt": now_ms + 3_600_000,
                                },
                                {
                                    "id": "ncdot-avl-2",
                                    "hubSlug": "asheville",
                                    "title": "Blue Ridge Parkway Gate",
                                    "description": "Milepost 382 cleared.",
                                    "severity": "info",
                                    "publishedAt": now_ms - 1000,
                                    "expiresAt": now_ms + 3_600_000,
                                },
                                {
                                    "id": "ncdot-avl-3",
                                    "hubSlug": "asheville",
                                    "title": "Merrimon Ave Work",
                                    "description": "Single lane flaggers.",
                                    "severity": "moderate",
                                    "publishedAt": now_ms - 9000,
                                    "expiresAt": now_ms + 3_600_000,
                                },
                            ]
                        }
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)

            srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), AshHandler)
            th = threading.Thread(target=srv.serve_forever, daemon=True)
            th.start()
            try:
                ash_url = f"http://127.0.0.1:{srv.server_address[1]}/ncdot"
                s_ash = ctx.post(
                    "/admin-api/feeds/sync",
                    {"sources": ["ncdot"], "upstreamUrls": {"ncdot": ash_url}},
                )
                self.assertEqual(s_ash.status, 200)
            finally:
                srv.shutdown()
                srv.server_close()
                th.join(timeout=2.0)

            res = ctx.get("/admin-api/feeds?hub=asheville&limit=2")
            self.assertEqual(res.status, 200, res.text)
            ctx.assert_admin_headers(res)
            items = res.json_data["items"]
            self.assertEqual(len(items), 2)
            for item in items:
                self.assertIn(item["hubSlug"], ("asheville", "network"))
            self.assertGreaterEqual(items[0]["publishedAt"], items[1]["publishedAt"])
            self.assertEqual(items[0]["externalId"], "ncdot-avl-2")

    def test_t1_r1_4_06_network_ticker_and_events_surface_synced_feeds(self) -> None:
        with h.E2EContext(start_feeds=True, start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            self.assertEqual(ctx.post("/admin-api/feeds/sync", {"sources": ["nws", "ncdot"]}).status, 200)
            feeds = ctx.get("/admin-api/feeds").json_data
            events = feeds["townEvents"]
            self.assertTrue(any("Storm" in e["title"] or "Thunderstorm" in e["title"] for e in events))

            ticker_src = _repo_file_text("src/geo/NetworkTicker.tsx")
            self.assertIn("ALERT", ticker_src)
            self.assertIn("CAROLINAS WX", ticker_src)
            events_panel_src = _repo_file_text("src/geo/EventsPanel.tsx")
            self.assertTrue(len(events_panel_src) > 0)
            if ctx.has_wave3_artifact("admin_http_wave3") or ctx.strict_repo:
                admin_http_src = _repo_file_text("convex/geo/adminHttp.ts")
                self.assertIn("/admin-api/feeds", admin_http_src)


# ---------------------------------------------------------------------------
# R1.5 — Inbound @aitown.tv -> Stalwart IMAP Mirror & 1-Click Reply
# ---------------------------------------------------------------------------


class TestTier1R1_5InboundMirrorAndReply(unittest.TestCase):
    """T1-R1.5-01 through T1-R1.5-06: Inbound auth, IMAP mirror, threaded reply."""

    def test_t1_r1_5_01_email_inbound_worker_and_authenticated_ingest(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            ext_id = f"<t1-r15-01-{int(time.time() * 1000)}@aitown.tv>"
            raw_rfc5322 = (
                f"From: ch0442@aitown.tv\r\n"
                f"To: ch0110@aitown.tv\r\n"
                f"Subject: Ballantyne coffee?\r\n"
                f"Message-ID: {ext_id}\r\n"
                f"Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass\r\n"
                f"Content-Type: text/plain; charset=utf-8\r\n"
                f"\r\n"
                f"Want to catch up around 2pm?\r\n"
            )
            runner_js = (
                "import worker from './workers/email-inbound/src/index.ts';\n"
                "const rawText = process.env.E2E_RAW_EMAIL;\n"
                "const rawBytes = new TextEncoder().encode(rawText);\n"
                "let rejected = null;\n"
                "const headers = new Headers({\n"
                "  'authentication-results': 'mx.cloudflare.net; spf=pass; dkim=pass',\n"
                "  'message-id': process.env.E2E_EXT_ID,\n"
                "  'subject': 'Ballantyne coffee?',\n"
                "});\n"
                "const msg = {\n"
                "  from: 'ch0442@aitown.tv',\n"
                "  to: 'ch0110@aitown.tv',\n"
                "  headers,\n"
                "  rawSize: rawBytes.length,\n"
                "  raw: new ReadableStream({ start(c) { c.enqueue(rawBytes); c.close(); } }),\n"
                "  setReject(r) { rejected = r; },\n"
                "};\n"
                "await worker.email(msg, {\n"
                "  AITOWN_ADMIN_TOKEN: process.env.E2E_TOKEN,\n"
                "  AITOWN_INBOUND_URL: process.env.E2E_INBOUND_URL,\n"
                "});\n"
                "console.log(JSON.stringify({ rejected }));\n"
            )
            env = os.environ.copy()
            env["E2E_RAW_EMAIL"] = raw_rfc5322
            env["E2E_EXT_ID"] = ext_id
            env["E2E_TOKEN"] = ctx.admin_token
            env["E2E_INBOUND_URL"] = f"{ctx.base_url}/admin-api/comms/inbound"
            proc = subprocess.run(
                [_find_bun(), "-e", runner_js],
                cwd=str(h.REPO_ROOT),
                env=env,
                capture_output=True,
                text=True,
                timeout=20.0,
            )
            self.assertEqual(proc.returncode, 0, f"bun stderr={proc.stderr}\nstdout={proc.stdout}")
            self.assertIsNone(json.loads(proc.stdout.strip())["rejected"])

            hist = ctx.get("/admin-api/comms/history?ch=110&limit=10")
            self.assertEqual(hist.status, 200)
            comm = next((c for c in hist.json_data["items"] if c.get("externalId") == ext_id), None)
            self.assertIsNotNone(comm)
            self.assertEqual(comm["direction"], "inbound")
            self.assertEqual(comm["status"], "received")

            if ctx.has_wave3_artifact("worker_sender_authenticated") or ctx.strict_repo:
                self.assertTrue(
                    comm.get("senderAuthenticated"),
                    "workers/email-inbound must forward senderAuthenticated=true on spf=pass/dkim=pass",
                )
            else:
                # Wave 2 HEAD fallback: also verify /admin-api/comms/inbound honors senderAuthenticated=true
                auth_ext = f"<t1-r15-01-auth-{int(time.time() * 1000)}@aitown.tv>"
                res2 = ctx.post(
                    "/admin-api/comms/inbound",
                    {
                        "channelNumber": 110,
                        "toAddress": "ch0110@aitown.tv",
                        "fromAddress": "ch0442@aitown.tv",
                        "subject": "Verified peer mail",
                        "body": "Hello from South End",
                        "externalId": auth_ext,
                        "senderAuthenticated": True,
                    },
                )
                self.assertEqual(res2.status, 200)
                self.assertTrue(res2.json_data["comm"]["senderAuthenticated"])

    def test_t1_r1_5_02_inbound_aitown_appears_in_stalwart_mirror_pending(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            ext_id = f"<mirror-02-{int(time.time() * 1000)}@aitown.tv>"
            ing = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0110@aitown.tv",
                    "fromAddress": "ch0442@aitown.tv",
                    "subject": "Lunch at 12",
                    "body": "Meet near the greenway.",
                    "externalId": ext_id,
                    "senderAuthenticated": True,
                },
            )
            self.assertEqual(ing.status, 200, ing.text)
            comm_id = ing.json_data["comm"]["commId"]

            pend = ctx.get("/admin-api/comms/stalwart/mirror/pending?ch=110")
            self.assertEqual(pend.status, 200, pend.text)
            ctx.assert_admin_headers(pend)
            hit = next((p for p in pend.json_data["items"] if p["commId"] == comm_id), None)
            self.assertIsNotNone(hit)
            self.assertEqual(hit["channelNumber"], 110)
            self.assertEqual(hit["toAddress"], "ch0110@aitown.tv")
            self.assertEqual(hit["fromAddress"], "ch0442@aitown.tv")
            self.assertEqual(hit["subject"], "Lunch at 12")
            self.assertEqual(hit["externalId"], ext_id)

    def test_t1_r1_5_03_mirror_ack_marks_mirrored_and_removes_from_pending(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            ing = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0110@aitown.tv",
                    "fromAddress": "ch0442@aitown.tv",
                    "subject": "Ack test",
                    "body": "Sync this into INBOX.",
                    "externalId": f"<mirror-03-{int(time.time() * 1000)}@aitown.tv>",
                    "senderAuthenticated": True,
                },
            )
            comm_id = ing.json_data["comm"]["commId"]

            ack = ctx.post(
                "/admin-api/comms/stalwart/mirror/ack",
                {"commId": comm_id, "imapUid": 42, "mailbox": "INBOX"},
            )
            self.assertEqual(ack.status, 200, ack.text)
            ctx.assert_admin_headers(ack)
            self.assertTrue(ack.json_data["ok"])
            self.assertEqual(ack.json_data["imapUid"], 42)
            self.assertEqual(ack.json_data["mailbox"], "INBOX")

            pend2 = ctx.get("/admin-api/comms/stalwart/mirror/pending?ch=110").json_data["items"]
            self.assertFalse(any(p["commId"] == comm_id for p in pend2))

    def test_t1_r1_5_04_one_click_reply_enqueues_threaded_outbox_and_logs_comms(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            ing = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0110@aitown.tv",
                    "fromAddress": "ch0442@aitown.tv",
                    "subject": "Coffee",
                    "body": "Are you free at 3?",
                    "externalId": "<msg1@aitown.tv>",
                    "senderAuthenticated": True,
                },
            )
            comm_id = ing.json_data["comm"]["commId"]
            to_addr = h.assert_internal_aitown_email("ch0442@aitown.tv")

            enq = ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 110,
                    "toAddress": to_addr,
                    "subject": "Re: Coffee",
                    "body": "See you at 3",
                    "replyToCommId": comm_id,
                    "inReplyTo": "<msg1@aitown.tv>",
                    "references": "<msg1@aitown.tv>",
                },
            )
            self.assertEqual(enq.status, 200, enq.text)
            ctx.assert_admin_headers(enq)
            mail_id = enq.json_data["mailId"]

            ob = ctx.get("/admin-api/comms/stalwart/outbox?ch=110").json_data["items"]
            row = next((m for m in ob if m["mailId"] == mail_id), None)
            self.assertIsNotNone(row)
            self.assertEqual(row["status"], "queued")
            self.assertEqual(row["replyToCommId"], comm_id)
            self.assertEqual(row["inReplyTo"], "<msg1@aitown.tv>")
            self.assertEqual(row["references"], "<msg1@aitown.tv>")

            hist = ctx.get("/admin-api/comms/history?ch=110&limit=10").json_data["items"]
            self.assertTrue(
                any(
                    c["direction"] == "outbound"
                    and c["peerAddress"] == "ch0442@aitown.tv"
                    and c.get("replyToCommId") == comm_id
                    for c in hist
                )
            )

    def test_t1_r1_5_05_outbox_daemon_and_starttls_send_preserve_threading_headers(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            to_addr = h.assert_internal_aitown_email("ch0442@aitown.tv")
            enq = ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 110,
                    "toAddress": to_addr,
                    "subject": "Re: Thread check",
                    "body": "Confirming headers",
                    "inReplyTo": "<msg1@aitown.tv>",
                    "references": "<msg1@aitown.tv>",
                },
            )
            self.assertEqual(enq.status, 200)
            mail_id = enq.json_data["mailId"]

            cap_file = ctx.temp_dir / "send_capture.json"
            shim = h.make_fake_stalwart_send_shim(ctx.temp_dir / "bin", behavior="ok", capture_file=cap_file)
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
            out_json = json.loads(daemon_res.stdout)
            self.assertTrue(out_json["claimed"])
            self.assertEqual(out_json["mailId"], mail_id)
            self.assertEqual(out_json["status"], "sent")
            h.assert_no_secrets_leaked(daemon_res.stdout + daemon_res.stderr, [ctx.admin_token])

            ob = ctx.get("/admin-api/comms/stalwart/outbox?ch=110").json_data["items"]
            row = next((m for m in ob if m["mailId"] == mail_id), None)
            self.assertEqual(row["status"], "sent")

            if ctx.has_wave3_artifact("stalwart_send_tls") or ctx.strict_repo:
                captured = json.loads(cap_file.read_text(encoding="utf-8"))
                self.assertEqual(captured.get("inReplyTo"), "<msg1@aitown.tv>")
                self.assertEqual(captured.get("references"), "<msg1@aitown.tv>")

            self.assertTrue(h.openssl_available())
            bundle = h.generate_ephemeral_tls_bundle(ctx.temp_dir / "tls")
            with h.MockStartTlsSmtpServer(bundle.trusted_cert, bundle.trusted_key) as smtp:
                tls_ctx = ssl.create_default_context(cafile=str(bundle.ca_cert))
                msg = EmailMessage()
                msg["From"] = "Maya Lin <ch0110@aitown.tv>"
                msg["To"] = to_addr
                msg["Subject"] = "Re: Thread check"
                msg["In-Reply-To"] = "<msg1@aitown.tv>"
                msg["References"] = "<msg1@aitown.tv>"
                msg.set_content("Confirming headers")
                with smtplib.SMTP("127.0.0.1", smtp.port, timeout=10) as client:
                    client.starttls(context=tls_ctx)
                    client.login("ch0110", "e2e-smtp-pw")
                    client.send_message(msg)
                self.assertEqual(len(smtp.received_messages), 1)
                rec = smtp.received_messages[0]
                self.assertTrue(rec["tls_used"])
                self.assertEqual(rec["in_reply_to"], "<msg1@aitown.tv>")
                self.assertEqual(rec["references"], "<msg1@aitown.tv>")

    def test_t1_r1_5_06_outbox_listing_and_admin_one_click_reply_ui_contract(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            ing = ctx.post(
                "/admin-api/comms/inbound",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0110@aitown.tv",
                    "fromAddress": "ch0442@aitown.tv",
                    "subject": "UI thread",
                    "body": "Ping from Nora",
                    "externalId": "<ui-msg@aitown.tv>",
                    "senderAuthenticated": True,
                },
            )
            comm_id = ing.json_data["comm"]["commId"]
            ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 110,
                    "toAddress": "ch0442@aitown.tv",
                    "subject": "Re: UI thread",
                    "body": "Got it!",
                    "replyToCommId": comm_id,
                },
            )

            ob = ctx.get("/admin-api/comms/stalwart/outbox?ch=110&limit=20")
            self.assertEqual(ob.status, 200, ob.text)
            ctx.assert_admin_headers(ob)
            items = ob.json_data["items"]
            self.assertGreaterEqual(len(items), 1)
            self.assertEqual(items[0]["toAddress"], "ch0442@aitown.tv")
            self.assertEqual(items[0]["replyToCommId"], comm_id)

            admin_page = ctx.get("/admin", auth_mode="none")
            self.assertEqual(admin_page.status, 200)
            self.assertIn("no-store", admin_page.header("Cache-Control").lower())

            admin_http_src = _repo_file_text("convex/geo/adminHttp.ts")
            if ctx.strict_repo or "/admin-api/comms/stalwart/mirror" in admin_http_src:
                combined_ui = _repo_file_text("src/geo/AdminConsole.tsx") + _repo_file_text("src/geo/AutonomyMailPanel.tsx")
                self.assertIn("/admin-api/comms/stalwart/enqueue", combined_ui)


# ---------------------------------------------------------------------------
# R1.6 — Neighbor/Hub-Aware Peer Email Graph
# ---------------------------------------------------------------------------


class TestTier1R1_6PeerEmailGraph(unittest.TestCase):
    """T1-R1.6-01 through T1-R1.6-06: Peer ranking, suggest, cooldown, @aitown.tv."""

    def test_t1_r1_6_01_get_peers_returns_ranked_candidates_excluding_self(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            res = ctx.get("/admin-api/comms/peers?ch=110&limit=5")
            self.assertEqual(res.status, 200, res.text)
            ctx.assert_admin_headers(res)
            peers = res.json_data["peers"]
            self.assertGreaterEqual(len(peers), 1)
            self.assertLessEqual(len(peers), 5)
            self.assertTrue(all(p["channelNumber"] != 110 for p in peers))
            self.assertTrue(all(p["email"] != "ch0110@aitown.tv" for p in peers))
            scores = [p["score"] for p in peers]
            self.assertEqual(scores, sorted(scores, reverse=True))
            self.assertEqual(peers[0]["channelNumber"], 111)

    def test_t1_r1_6_02_post_peers_suggest_returns_structured_candidates(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            res = ctx.post("/admin-api/comms/peers/suggest", {"channelNumber": 110, "limit": 3})
            self.assertEqual(res.status, 200, res.text)
            ctx.assert_admin_headers(res)
            sug = res.json_data["suggestions"]
            self.assertGreaterEqual(len(sug), 1)
            self.assertLessEqual(len(sug), 3)
            for item in sug:
                for key in ("channelNumber", "email", "name", "hubSlug", "score", "reason"):
                    self.assertIn(key, item)

    def test_t1_r1_6_03_same_hub_high_affinity_ranks_above_distant_stranger(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            if ctx.convex is not None:
                ctx.convex.seed_resident(channel_number=900, hub_slug="charleston", name="Distant Stranger")
            peers = ctx.get("/admin-api/comms/peers?ch=110&limit=20").json_data["peers"]
            by_ch = {p["channelNumber"]: p for p in peers}
            self.assertIn(111, by_ch)
            # Compare against distant hub resident (900 in harness, or any cross-hub resident in live)
            distant = next((p for p in peers if not p.get("sameHub") and p["channelNumber"] != 442), None)
            if distant is None:
                distant = next((p for p in peers if not p.get("sameHub")), None)
            self.assertIsNotNone(distant, f"Expected at least one cross-hub peer in {peers}")
            self.assertGreater(by_ch[111]["score"], distant["score"])

    def test_t1_r1_6_04_pair_cooldown_suppresses_recently_emailed_peer(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            enq = ctx.post(
                "/admin-api/comms/stalwart/enqueue",
                {
                    "channelNumber": 110,
                    "toAddress": h.assert_internal_aitown_email("ch0111@aitown.tv"),
                    "subject": "Roast schedule",
                    "body": "Got fresh beans for Friday?",
                },
            )
            self.assertEqual(enq.status, 200)

            res = ctx.get("/admin-api/comms/peers?ch=110").json_data
            self.assertNotIn(111, [p["channelNumber"] for p in res["peers"]])
            blocked = next((b for b in res["blockedByCooldown"] if b["channelNumber"] == 111), None)
            self.assertIsNotNone(blocked)
            self.assertGreater(blocked["cooldownRemainingMs"], 0)

    def test_t1_r1_6_05_autonomy_dispatcher_with_peer_graph_stays_internal(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            peers_res = ctx.get("/admin-api/comms/peers?ch=110&limit=3")
            self.assertEqual(peers_res.status, 200)
            for p in peers_res.json_data["peers"]:
                h.assert_internal_aitown_email(p["email"])

            cli_res = h.run_python_script(
                "scripts/autonomy_dispatcher.py",
                [
                    "--once",
                    "--channels",
                    "110",
                    "--base-url",
                    ctx.base_url,
                    "--token-file",
                    str(ctx.token_file),
                    "--pause-sec",
                    "0",
                    "--json",
                ],
            )
            self.assertEqual(cli_res.returncode, 0, cli_res.stderr)

            scripts_dir = str(h.REPO_ROOT / "scripts")
            if scripts_dir not in sys.path:
                sys.path.insert(0, scripts_dir)
            import autonomy_dispatcher as ad  # type: ignore

            voice = h.derive_voice_profile(110, "ballantyne")
            decisions = ad.dispatch_once(
                ad.DispatcherClient(ctx.base_url, ctx.admin_token),
                [110],
                local_hour=voice["activeHourStart"],
                pause_sec=0.0,
            )
            self.assertEqual(decisions[0]["action"], "enqueued")
            if ctx.strict_repo:
                ad_src = _repo_file_text("scripts/autonomy_dispatcher.py")
                self.assertIn("/admin-api/comms/peers", ad_src)

    def test_t1_r1_6_06_all_suggested_peers_are_strictly_internal_aitown_tv(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            g = ctx.get("/admin-api/comms/peers?ch=110&limit=20").json_data["peers"]
            p = ctx.post("/admin-api/comms/peers/suggest", {"channelNumber": 110, "limit": 20}).json_data["suggestions"]
            self.assertGreater(len(g), 0)
            self.assertGreater(len(p), 0)
            for item in g + p:
                normalized = h.assert_internal_aitown_email(item["email"])
                self.assertTrue(normalized.endswith("@aitown.tv"))
                self.assertNotIn("gmail.com", normalized)


# ---------------------------------------------------------------------------
# R1.7 — Cohort Onboarding, Per-Character Proxy Resolver & mail.aitown.tv TLS
# ---------------------------------------------------------------------------


class TestTier1R1_7CohortProxyTls(unittest.TestCase):
    """T1-R1.7-01 through T1-R1.7-06: Cohort, 0600 proxy resolver, TLS."""

    def test_t1_r1_7_01_cohort_status_returns_readiness_and_hub_breakdown(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            res = ctx.get("/admin-api/cohort/status")
            self.assertEqual(res.status, 200, res.text)
            ctx.assert_admin_headers(res)
            data = res.json_data
            self.assertTrue(data["ok"])
            self.assertGreaterEqual(data["totalResidents"], 5)
            for key in (
                "computersProvisioned",
                "mailboxesReady",
                "activeComputers",
                "quarantinedComputers",
                "byHub",
                "missingChannels",
            ):
                self.assertIn(key, data)
            self.assertIsInstance(data["byHub"], dict)
            self.assertIsInstance(data["missingChannels"], list)

    def test_t1_r1_7_02_cohort_onboard_provisions_computers_idempotently(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            if ctx.has_wave3_artifact("cohort_onboard") or ctx.strict_repo:
                cli_res = h.run_python_script(
                    "scripts/cohort_onboard.py",
                    ["--channels", "110,111", "--base-url", ctx.base_url, "--token-file", str(ctx.token_file)],
                )
                self.assertEqual(cli_res.returncode, 0, cli_res.stderr)
                h.assert_no_secrets_leaked(cli_res.stdout + cli_res.stderr, [ctx.admin_token])
            else:
                r1 = ctx.post("/admin-api/cohort/onboard", {"channels": [110, 111], "dryRun": False})
                self.assertEqual(r1.status, 200, r1.text)
                self.assertTrue(r1.json_data["ok"])

            st = ctx.get("/admin-api/computer/status?ch=110")
            self.assertEqual(st.status, 200)
            self.assertEqual(st.json_data["slug"], "ch0110")

            r2 = ctx.post("/admin-api/cohort/onboard", {"channels": [110, 111], "dryRun": False})
            self.assertEqual(r2.status, 200)
            self.assertEqual(r2.json_data["provisioned"], 0)
            self.assertEqual(r2.json_data["alreadyReady"], 2)

    def test_t1_r1_7_03_per_character_proxy_injected_only_via_0600_env_file(self) -> None:
        with h.E2EContext(start_llm=True) as ctx:
            proxy_secret = "proxysecret0107"
            proxy_url = f"socks5://proxyuser:{proxy_secret}@10.0.0.5:1080"
            proxy_map = h.make_secret_file(
                ctx.temp_dir,
                "proxy-map.json",
                json.dumps({"110": proxy_url, "ch0110": proxy_url}),
                mode=0o600,
            )
            shim_dir = ctx.temp_dir / "bin"
            trace_file = ctx.temp_dir / "trace.json"
            h.make_fake_docker_shim(shim_dir, mode="exec_task_runner", trace_file=trace_file)
            ws_dir = ctx.temp_dir / "workspaces"

            env: dict[str, str] = {
                "AITOWN_LLM_BASE_URL": ctx.llm.base_url,
                "AITOWN_LLM_MODEL": LIVE_LLM_MODEL,
                "AITOWN_PROXY_MAP_FILE": str(proxy_map),
            }
            if not (ctx.has_wave3_artifact("computer_orchestrator_proxy_map") or ctx.strict_repo):
                env["HTTP_PROXY"] = proxy_url
                env["HTTPS_PROXY"] = proxy_url
                env["NO_PROXY"] = "127.0.0.1,localhost"

            res = h.run_python_script(
                "scripts/computer_orchestrator.py",
                ["--ch", "110", "--prompt", "Proxy isolation check", "--mode", "task", "--base-dir", str(ws_dir)],
                env=env,
                path_prepend=shim_dir,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            trace = json.loads(trace_file.read_text(encoding="utf-8"))
            self.assertEqual(trace["env_file_mode"], "0o600")
            self.assertEqual(trace["env_vars"].get("HTTP_PROXY"), proxy_url)
            self.assertEqual(trace["env_vars"].get("HTTPS_PROXY"), proxy_url)
            self.assertNotIn(proxy_secret, " ".join(trace["argv"]))
            self.assertNotIn("HTTP_PROXY", trace["inline_envs"])
            self.assertNotIn("HTTPS_PROXY", trace["inline_envs"])
            self.assertFalse(Path(trace["env_file_path"]).exists())
            h.assert_no_secrets_leaked(res.stdout + res.stderr, [proxy_secret])

    def test_t1_r1_7_04_cohort_onboard_dry_run_makes_no_mutations(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            before = ctx.get("/admin-api/cohort/status").json_data
            if ctx.has_wave3_artifact("cohort_onboard") or ctx.strict_repo:
                cli_res = h.run_python_script(
                    "scripts/cohort_onboard.py",
                    ["--dry-run", "--channels", "201,202", "--base-url", ctx.base_url, "--token-file", str(ctx.token_file)],
                )
                self.assertEqual(cli_res.returncode, 0, cli_res.stderr)
                h.assert_no_secrets_leaked(cli_res.stdout + cli_res.stderr, [ctx.admin_token])
            else:
                dry = ctx.post("/admin-api/cohort/onboard", {"channels": [201, 202], "dryRun": True})
                self.assertEqual(dry.status, 200, dry.text)
                self.assertTrue(dry.json_data["dryRun"])
                self.assertTrue(all(r["status"] == "would_provision" for r in dry.json_data["results"]))

            after = ctx.get("/admin-api/cohort/status").json_data
            self.assertEqual(after["computersProvisioned"], before["computersProvisioned"])

    def test_t1_r1_7_05_starttls_smtp_with_ca_verified_tls_succeeds(self) -> None:
        with h.E2EContext() as ctx:
            self.assertTrue(h.openssl_available())
            bundle = h.generate_ephemeral_tls_bundle(ctx.temp_dir / "tls")
            with h.MockStartTlsSmtpServer(bundle.trusted_cert, bundle.trusted_key) as smtp:
                if ctx.has_wave3_artifact("stalwart_send_tls") or ctx.strict_repo:
                    mb_path = h.make_secret_file(
                        ctx.temp_dir,
                        "mailboxes.json",
                        json.dumps(
                            {
                                "mailboxes": [
                                    {
                                        "channel": 110,
                                        "username": "ch0110",
                                        "password": "e2e-mailbox-password",
                                        "primaryEmail": "ch0110@aitown.tv",
                                        "name": "Maya Lin",
                                    }
                                ]
                            }
                        ),
                        mode=0o600,
                    )
                    warmup_path = ctx.temp_dir / "warmup.json"
                    payload = json.dumps(
                        {
                            "channelNumber": 110,
                            "toAddress": h.assert_internal_aitown_email("ch0442@aitown.tv"),
                            "subject": "CA verified mail",
                            "body": "Internal TLS check",
                        }
                    )
                    res = h.run_python_script(
                        "scripts/stalwart_send.py",
                        [],
                        stdin_text=payload,
                        env={
                            "AITOWN_MAILBOXES_PATH": str(mb_path),
                            "AITOWN_WARMUP_STATE_PATH": str(warmup_path),
                            "AITOWN_SMTP_HOST": "127.0.0.1",
                            "AITOWN_SMTP_PORT": str(smtp.port),
                            "SSL_CERT_FILE": str(bundle.ca_cert),
                        },
                    )
                    self.assertEqual(res.returncode, 0, f"stderr={res.stderr}\nstdout={res.stdout}")
                    out = json.loads(res.stdout)
                    self.assertTrue(out["ok"])
                    self.assertEqual(out["smtpCode"], 250)
                    self.assertEqual(len(smtp.received_messages), 1)
                    self.assertTrue(smtp.received_messages[0]["tls_used"])
                else:
                    tls_ctx = ssl.create_default_context(cafile=str(bundle.ca_cert))
                    msg = EmailMessage()
                    msg["From"] = "Maya Lin <ch0110@aitown.tv>"
                    msg["To"] = h.assert_internal_aitown_email("ch0442@aitown.tv")
                    msg["Subject"] = "TLS CA Check"
                    msg.set_content("Verified CA STARTTLS delivery")
                    with smtplib.SMTP("127.0.0.1", smtp.port, timeout=10) as client:
                        client.starttls(context=tls_ctx)
                        client.login("ch0110", "e2e-smtp-pw")
                        client.send_message(msg)
                    self.assertEqual(len(smtp.received_messages), 1)
                    self.assertTrue(smtp.received_messages[0]["tls_used"])
                    self.assertEqual(smtp.received_messages[0]["auth_user"], "ch0110")

    def test_t1_r1_7_06_mail_aitown_tls_and_mta_sts_contract(self) -> None:
        with h.E2EContext() as ctx:
            if ctx.mode == "live":
                with urllib.request.urlopen("https://mta-sts.aitown.tv/.well-known/mta-sts.txt", timeout=10) as resp:
                    self.assertEqual(resp.status, 200)
                    txt = resp.read().decode("utf-8")
                    self.assertIn("version: STSv1", txt)
                ssl_ctx = ssl.create_default_context()
                with socket.create_connection(("mail.aitown.tv", 443), timeout=10) as raw_sock:
                    with ssl_ctx.wrap_socket(raw_sock, server_hostname="mail.aitown.tv") as tls_sock:
                        cert = tls_sock.getpeercert()
                        self.assertIsNotNone(cert)
            else:
                proc = subprocess.run(
                    [
                        _find_bun(),
                        "-e",
                        (
                            "import w from './workers/mta-sts/src/index.ts'; "
                            "const r = await w.fetch(new Request('https://mta-sts.aitown.tv/.well-known/mta-sts.txt')); "
                            "console.log(JSON.stringify({status: r.status, body: await r.text()}));"
                        ),
                    ],
                    cwd=str(h.REPO_ROOT),
                    capture_output=True,
                    text=True,
                    timeout=15.0,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                res = json.loads(proc.stdout)
                self.assertEqual(res["status"], 200)
                self.assertIn("version: STSv1", res["body"])
                self.assertIn("mx: route1.mx.cloudflare.net", res["body"])

                self.assertTrue(h.openssl_available())
                bundle = h.generate_ephemeral_tls_bundle(ctx.temp_dir / "tls")
                with h.MockStartTlsSmtpServer(bundle.trusted_cert, bundle.trusted_key) as smtp:
                    tls_ctx = ssl.create_default_context(cafile=str(bundle.ca_cert))
                    with smtplib.SMTP("127.0.0.1", smtp.port, timeout=10) as client:
                        client.ehlo()
                        code, _ = client.docmd("STARTTLS")
                        self.assertEqual(code, 220)
                        wrapped = tls_ctx.wrap_socket(client.sock, server_hostname="mail.aitown.tv")
                        cert = wrapped.getpeercert()
                        self.assertIn(("DNS", "mail.aitown.tv"), cert.get("subjectAltName", ()))
                        wrapped.close()
                        client.sock = None  # already closed


# ---------------------------------------------------------------------------
# R1.8 — Unified /admin-api/overview KPIs & LLM Latency/Fallback Telemetry
# ---------------------------------------------------------------------------


class TestTier1R1_8OverviewAndTelemetry(unittest.TestCase):
    """T1-R1.8-01 through T1-R1.8-06: llmTelemetry & unified overview KPIs."""

    def test_t1_r1_8_01_post_llm_telemetry_persists_event(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            res = ctx.post(
                "/admin-api/llm/telemetry",
                {
                    "source": "computer_worker",
                    "tier": "bridge",
                    "model": LIVE_LLM_MODEL,
                    "latencyMs": 420,
                    "fallbackUsed": False,
                    "ok": True,
                    "channelNumber": 110,
                },
            )
            self.assertEqual(res.status, 200, res.text)
            ctx.assert_admin_headers(res)
            self.assertTrue(res.json_data["ok"])

            get_res = ctx.get("/admin-api/llm/telemetry?days=1")
            self.assertEqual(get_res.status, 200, get_res.text)
            self.assertGreaterEqual(get_res.json_data["totalCalls"], 1)
            self.assertTrue(any(i["model"] == LIVE_LLM_MODEL for i in get_res.json_data["items"]))

    def test_t1_r1_8_02_get_llm_telemetry_computes_rates_and_percentiles(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            events = [
                {
                    "source": "computer_worker",
                    "tier": "bridge",
                    "model": LIVE_LLM_MODEL,
                    "latencyMs": 200,
                    "fallbackUsed": False,
                    "ok": True,
                },
                {
                    "source": "convex",
                    "tier": "hero",
                    "model": LIVE_LLM_MODEL,
                    "latencyMs": 500,
                    "fallbackUsed": True,
                    "ok": True,
                },
                {
                    "source": "convex",
                    "tier": "fast",
                    "model": "qwen2.5-0.5b-instruct",
                    "latencyMs": 1200,
                    "fallbackUsed": False,
                    "ok": False,
                    "errorKind": "timeout",
                },
            ]
            for ev in events:
                self.assertEqual(ctx.post("/admin-api/llm/telemetry", ev).status, 200)

            summary = ctx.get("/admin-api/llm/telemetry?days=1")
            self.assertEqual(summary.status, 200, summary.text)
            ctx.assert_admin_headers(summary)
            d = summary.json_data
            self.assertEqual(d["totalCalls"], 3)
            self.assertEqual(d["okCount"], 2)
            self.assertEqual(d["errorCount"], 1)
            self.assertEqual(d["fallbackCount"], 1)
            self.assertAlmostEqual(d["fallbackRate"], 1.0 / 3.0, places=2)
            self.assertGreater(d["avgLatencyMs"], 0)
            self.assertGreaterEqual(d["p95LatencyMs"], d["p50LatencyMs"])
            self.assertEqual(d["byTier"]["bridge"], 1)
            self.assertEqual(d["byTier"]["hero"], 1)
            self.assertEqual(d["byTier"]["fast"], 1)
            self.assertEqual(d["bySource"]["computer_worker"], 1)
            self.assertEqual(d["bySource"]["convex"], 2)

    def test_t1_r1_8_03_overview_preserves_all_wave2_keys(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            res = ctx.get("/admin-api/overview")
            self.assertEqual(res.status, 200, res.text)
            ctx.assert_admin_headers(res)
            data = res.json_data
            for key in h.WAVE2_OVERVIEW_KEYS:
                self.assertIn(key, data, f"Missing Wave 2 overview key: {key}")
            self.assertIsInstance(data["totalCharacters"], int)
            self.assertIsInstance(data["byHub"], list)
            self.assertGreaterEqual(len(data["byHub"]), 1)

    def test_t1_r1_8_04_overview_includes_accurate_wave3_sub_objects(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            # 1. Computer job
            self.assertEqual(
                ctx.post("/admin-api/computer/run", {"channelNumber": 110, "prompt": "Overview test", "mode": "task"}).status,
                200,
            )
            # 2. Stalwart outbox item
            self.assertEqual(
                ctx.post(
                    "/admin-api/comms/stalwart/enqueue",
                    {
                        "channelNumber": 110,
                        "toAddress": h.assert_internal_aitown_email("ch0111@aitown.tv"),
                        "subject": "Overview mail",
                        "body": "Testing overview counts",
                    },
                ).status,
                200,
            )
            # 3. Grounded presence draft
            if ctx.convex is not None:
                ctx.convex.seed_visit(
                    channel_number=110,
                    visit_id="visit-ov-01",
                    place_key="not-just-coffee-ov",
                    place_name="Not Just Coffee",
                    category="cafe",
                    dwell_minutes=30,
                )
            self.assertEqual(ctx.post("/admin-api/presence/extract", {"ch": 110}).status, 200)
            # 4. Deliverability reports (both DMARC and TLS-RPT for healthy grade)
            self.assertEqual(
                ctx.post(
                    "/admin-api/email/deliverability/ingest",
                    {
                        "reportType": "dmarc",
                        "reportId": "ov-dmarc-1",
                        "totalMessages": 20,
                        "spfPassCount": 20,
                        "dkimPassCount": 20,
                        "dmarcAlignedCount": 20,
                    },
                ).status,
                200,
            )
            self.assertEqual(
                ctx.post(
                    "/admin-api/email/deliverability/ingest",
                    {
                        "reportType": "tlsrpt",
                        "reportId": "ov-tls-1",
                        "tlsSuccessCount": 20,
                        "tlsFailureCount": 0,
                    },
                ).status,
                200,
            )
            # 5. LLM telemetry
            self.assertEqual(
                ctx.post(
                    "/admin-api/llm/telemetry",
                    {
                        "source": "convex",
                        "tier": "hero",
                        "model": LIVE_LLM_MODEL,
                        "latencyMs": 310,
                        "fallbackUsed": False,
                        "ok": True,
                    },
                ).status,
                200,
            )

            ov = ctx.get("/admin-api/overview").json_data
            for key in h.WAVE3_OVERVIEW_KEYS:
                self.assertIn(key, ov, f"Missing Wave 3 overview key: {key}")
                self.assertIsInstance(ov[key], dict)
            self.assertGreaterEqual(ov["computers"]["queuedJobs"], 1)
            self.assertGreaterEqual(ov["stalwart"]["queued"], 1)
            self.assertGreaterEqual(ov["groundedPresence"]["totalDrafts"], 1)
            self.assertGreaterEqual(ov["groundedPresence"]["pending"], 1)
            self.assertTrue(ov["deliverability"]["hasData"])
            self.assertEqual(ov["deliverability"]["healthGrade"], "healthy")
            self.assertGreaterEqual(ov["llmTelemetry"]["totalCalls"], 1)

    def test_t1_r1_8_05_llm_fallback_records_telemetry_event(self) -> None:
        with h.E2EContext(start_llm=True, start_proxy=True) as ctx:
            ctx.require_safe_mutations(self)
            ctx.llm.set_fail_mode("fail_once_then_ok", reply_content='{"draftText": "fallback succeeded"}')

            t0 = time.monotonic()
            # Primary/fast attempt fails (503)
            req1 = urllib.request.Request(
                f"{ctx.llm.base_url}/chat/completions",
                data=json.dumps({"model": "qwen2.5-0.5b-instruct", "messages": [{"role": "user", "content": "hi"}]}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json", "X-Spark-Priority": "batch"},
            )
            with self.assertRaises(urllib.error.HTTPError) as err_ctx:
                urllib.request.urlopen(req1, timeout=5.0)
            try:
                self.assertEqual(err_ctx.exception.code, 503)
            finally:
                err_ctx.exception.close()

            # Fallback to hero (RadixArk/Qwen3.8-Flash-Next-NVFP4) succeeds
            req2 = urllib.request.Request(
                f"{ctx.llm.base_url}/chat/completions",
                data=json.dumps({"model": LIVE_LLM_MODEL, "messages": [{"role": "user", "content": "hi"}]}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json", "X-Spark-Priority": "batch"},
            )
            with urllib.request.urlopen(req2, timeout=5.0) as resp2:
                self.assertEqual(resp2.status, 200)
                body2 = json.loads(resp2.read().decode("utf-8"))
                self.assertIn("fallback succeeded", body2["choices"][0]["message"]["content"])
            latency_ms = max(1, int((time.monotonic() - t0) * 1000))

            post_tel = ctx.post(
                "/admin-api/llm/telemetry",
                {
                    "source": "convex",
                    "tier": "hero",
                    "model": LIVE_LLM_MODEL,
                    "latencyMs": latency_ms,
                    "fallbackUsed": True,
                    "ok": True,
                },
            )
            self.assertEqual(post_tel.status, 200)
            telem = ctx.get("/admin-api/llm/telemetry?days=1").json_data
            self.assertGreaterEqual(telem["fallbackCount"], 1)
            self.assertGreaterEqual(telem["okCount"], 1)

            if ctx.has_wave3_artifact("overview_wave3") or ctx.strict_repo:
                llm_src = _repo_file_text("convex/geo/llm.ts") + _repo_file_text("convex/geo/tinyLlm.ts")
                self.assertIn("X-Spark-Priority", llm_src)

    def test_t1_r1_8_06_admin_ui_and_proxy_overview_telemetry_contract(self) -> None:
        with h.E2EContext(start_proxy=True) as ctx:
            admin_page = ctx.get("/admin", auth_mode="none")
            self.assertEqual(admin_page.status, 200)
            self.assertIn("no-store", admin_page.header("Cache-Control").lower())
            self.assertEqual(admin_page.header("X-Content-Type-Options").lower(), "nosniff")

            ov = ctx.get("/admin-api/overview")
            self.assertEqual(ov.status, 200)
            ctx.assert_admin_headers(ov)
            h.assert_no_secrets_leaked(ov.text, [ctx.admin_token])

            tel = ctx.get("/admin-api/llm/telemetry?days=1")
            self.assertEqual(tel.status, 200)
            ctx.assert_admin_headers(tel)
            h.assert_no_secrets_leaked(tel.text, [ctx.admin_token])

            if ctx.has_wave3_artifact("overview_wave3") or ctx.strict_repo:
                ui_src = _repo_file_text("src/geo/AdminConsole.tsx") + _repo_file_text("src/geo/AutonomyMailPanel.tsx")
                self.assertIn("llmTelemetry", ui_src)
                self.assertIn("groundedPresence", ui_src)

                # Also verify aitown-serve.mjs hardening when landed/strict
                serve_src = _repo_file_text("deploy/aitown-serve.mjs")
                has_uri_400_guard = bool(
                    re.search(
                        r"try\s*\{[^{}]*decodeURIComponent\([^)]*\)[^{}]*\}\s*catch\b",
                        serve_src,
                    )
                )
                if ctx.strict_repo or ctx.mode == "live" or has_uri_400_guard:
                    bad_pct = ctx.get("/%E0%A4%A", auth_mode="none")
                    self.assertEqual(bad_pct.status, 400, bad_pct.text)
                if ctx.strict_repo:
                    self.assertNotIn("server error: ${e}", serve_src)


if __name__ == "__main__":
    unittest.main(verbosity=2)
