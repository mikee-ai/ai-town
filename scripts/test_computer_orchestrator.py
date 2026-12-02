#!/usr/bin/env python3
"""Unit tests for scripts/computer_orchestrator.py (US-006)."""

from __future__ import annotations

import http.server
import io
import json
import os
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import computer_orchestrator as co  # noqa: E402


class FakeProc:
    def __init__(self, returncode: int = 0, stdout: str = "", stderr: str = "") -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class Recorder:
    """Stands in for subprocess.run and records the command it was given."""

    def __init__(self, returncode: int = 0, stdout: str = "", stderr: str = "") -> None:
        self.calls: list[list[str]] = []
        self.kwargs: list[dict] = []
        self.result = FakeProc(returncode, stdout, stderr)

    def __call__(self, command, **kwargs):
        self.calls.append(list(command))
        self.kwargs.append(kwargs)
        return self.result


class WorkspaceTests(unittest.TestCase):
    def test_slug_formatting(self):
        self.assertEqual(co.workspace_paths(1, "/tmp/base")["slug"], "ch0001")
        self.assertEqual(co.workspace_paths(110, "/tmp/base")["slug"], "ch0110")
        self.assertEqual(co.workspace_paths(1620, "/tmp/base")["slug"], "ch1620")

    def test_paths_layout(self):
        paths = co.workspace_paths(110, "/tmp/base")
        self.assertEqual(paths["work_dir"], Path("/tmp/base/ch0110/work_dir"))
        self.assertEqual(paths["memory"], Path("/tmp/base/ch0110/memory"))
        self.assertEqual(paths["browser_profile"], Path("/tmp/base/ch0110/browser-profile"))
        self.assertEqual(paths["knowledge"], Path("/tmp/base/ch0110/knowledge"))

    def test_invalid_channel_rejected(self):
        for bad in (0, 1621, -5, True, "110"):
            with self.assertRaises(co.InvalidJobError):
                co.workspace_paths(bad, "/tmp/base")  # type: ignore[arg-type]

    def test_provision_creates_private_dirs(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = co.workspace_paths(7, tmp)
            co.provision_workspace(paths)
            for key in ("work_dir", "memory", "browser_profile", "knowledge"):
                directory = Path(paths[key])
                self.assertTrue(directory.is_dir(), key)
                self.assertEqual(stat.S_IMODE(os.stat(directory).st_mode), 0o700, key)
            self.assertEqual(stat.S_IMODE(os.stat(paths["base_dir"]).st_mode), 0o700)
            # idempotent
            co.provision_workspace(paths)
            self.assertTrue(Path(paths["work_dir"]).is_dir())

    def test_provision_dry_run_touches_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths = co.workspace_paths(9, Path(tmp) / "base")
            co.provision_workspace(paths, dry_run=True)
            self.assertFalse(Path(tmp, "base").exists())


class DockerCommandTests(unittest.TestCase):
    def _command(self, **overrides):
        paths = co.workspace_paths(110, "/tmp/base")
        kwargs = {"paths": paths, "prompt": "check inbox", "env_file": None}
        kwargs.update(overrides)
        return co.build_docker_command(**kwargs)

    def test_security_flags_and_limits(self):
        cmd = self._command()
        self.assertEqual(cmd[:3], ["docker", "run", "--rm"])
        for flag in (
            "--memory=512m",
            "--memory-swap=512m",
            "--cpus=0.5",
            "--pids-limit=256",
            "--security-opt=no-new-privileges",
            "--cap-drop=ALL",
        ):
            self.assertIn(flag, cmd)
        self.assertNotIn("--privileged", cmd)
        self.assertNotIn("--network=none", cmd)

    def test_bind_mounts(self):
        cmd = self._command()
        mounts = [cmd[i + 1] for i, part in enumerate(cmd) if part == "--mount"]
        self.assertEqual(len(mounts), 4)
        self.assertIn("type=bind,source=/tmp/base/ch0110/work_dir,target=/a0/work_dir", mounts)
        self.assertIn("type=bind,source=/tmp/base/ch0110/memory,target=/a0/memory", mounts)
        self.assertIn(
            "type=bind,source=/tmp/base/ch0110/browser-profile,target=/a0/browser-profile",
            mounts,
        )
        self.assertIn("type=bind,source=/tmp/base/ch0110/knowledge,target=/a0/knowledge", mounts)
        self.assertEqual(cmd[cmd.index("-w") + 1], "/a0/work_dir")

    def test_image_and_prompt(self):
        cmd = self._command(mode="browser")
        self.assertEqual(cmd[-1], co.DEFAULT_IMAGE)
        self.assertIn("A0_PROMPT=check inbox", cmd)
        self.assertIn("A0_MODE=browser", cmd)

    def test_budget_clamped(self):
        cmd = self._command(memory_mb=8192, cpus=4.0)
        self.assertIn("--memory=512m", cmd)
        self.assertIn("--cpus=0.5", cmd)
        cmd = self._command(memory_mb=64, cpus=0.01)
        self.assertIn("--memory=128m", cmd)
        self.assertIn("--cpus=0.1", cmd)

    def test_network_disabled(self):
        self.assertIn("--network=none", self._command(network_enabled=False))

    def test_env_file_flag_instead_of_inline_env(self):
        cmd = self._command(env_file="/tmp/aitown-env-test.env")
        self.assertIn("--env-file", cmd)
        self.assertEqual(cmd[cmd.index("--env-file") + 1], "/tmp/aitown-env-test.env")
        self.assertNotIn("HTTP_PROXY=http", " ".join(cmd))

    def test_task_mode_runs_headless_python_runner(self):
        cmd = self._command(mode="task")
        self.assertEqual(cmd[cmd.index("--entrypoint") + 1], "python3")
        self.assertEqual(cmd[-3], co.DEFAULT_IMAGE)
        self.assertEqual(cmd[-2], "-c")
        script = cmd[-1]
        self.assertIn("AITOWN_LLM_BASE_URL", script)
        self.assertIn("/chat/completions", script)
        self.assertIn("dryRun", script)
        self.assertNotIn("input(", script)

    def test_bad_mode_and_prompt_rejected(self):
        with self.assertRaises(co.InvalidJobError):
            self._command(mode="recursive")
        with self.assertRaises(co.InvalidJobError):
            co.validate_prompt("   ")
        with self.assertRaises(co.InvalidJobError):
            co.validate_prompt("x" * (co.MAX_PROMPT_CHARS + 1))


class RedactionTests(unittest.TestCase):
    def test_url_credentials_redacted(self):
        redacted = co.redact_secrets("HTTPS_PROXY=https://svc:s3cr3t@proxy.local:443")
        self.assertNotIn("s3cr3t", redacted)
        self.assertIn("https://***:***@proxy.local:443", redacted)

    def test_bearer_and_header_redacted(self):
        self.assertNotIn("abcdef123", co.redact_secrets("Authorization: Bearer abcdef123"))
        self.assertNotIn(
            "tok_live_9", co.redact_secrets("X-Admin-Token: tok_live_9")
        )

    def test_known_secret_redacted_everywhere(self):
        secret = "adm1n-s3cret-value"
        text = f"cmd --token {secret} && header {secret}"
        redacted = co.redact_secrets(text, (secret,))
        self.assertNotIn(secret, redacted)
        self.assertEqual(redacted.count("***"), 2)

    def test_bearer_and_admin_token_with_base64_chars_no_suffix_leak(self):
        raw = 'Authorization: Bearer abc+def/ghi=123 X-Admin-Token: "tok+1/2=3"'
        redacted_with_secrets = co.redact_secrets(
            raw, ["abc+def/ghi=123", "tok+1/2=3"]
        )
        for leak in ("abc", "def", "ghi", "123", "tok", "+1/2=3"):
            self.assertNotIn(leak, redacted_with_secrets)

        redacted_without_secrets = co.redact_secrets(raw)
        for leak in ("abc", "def", "ghi", "123", "tok", "+1/2=3"):
            self.assertNotIn(leak, redacted_without_secrets)

        # Pathological 1-char secret must not corrupt JSON integers
        json_line = '{"ok": true, "latencyMs": 321}'
        self.assertEqual(co.redact_secrets(json_line, ["1"]), json_line)

    def test_command_preview_hides_proxy_password(self):
        import shlex

        paths = co.workspace_paths(3, "/tmp/base")
        with tempfile.TemporaryDirectory() as tmp:
            env_path = co.write_env_file(
                {"HTTP_PROXY": "http://user:hunter2@10.0.0.1:8080"}, directory=tmp
            )
            try:
                cmd = co.build_docker_command(paths=paths, prompt="hi", env_file=env_path)
                preview = co.redact_secrets(shlex.join(cmd))
                self.assertNotIn("hunter2", preview)
                self.assertIn("hunter2", env_path.read_text(encoding="utf-8"))
            finally:
                co.remove_env_file(env_path)


class EnvFileTests(unittest.TestCase):
    def test_env_file_text_rejects_injection(self):
        self.assertEqual(
            co.build_env_file_text({"B_KEY": "2", "A_KEY": "1"}), "A_KEY=1\nB_KEY=2\n"
        )
        self.assertEqual(co.build_env_file_text({}), "")
        with self.assertRaises(co.InvalidJobError):
            co.build_env_file_text({"A_KEY": "1\nB_KEY=2"})
        with self.assertRaises(co.InvalidJobError):
            co.build_env_file_text({"bad-key": "1"})

    def test_env_file_is_0600_then_deleted_and_argv_is_clean(self):
        captured = {}

        def runner(command, **kwargs):
            path = Path(command[command.index("--env-file") + 1])
            captured["path"] = path
            captured["mode"] = stat.S_IMODE(os.stat(path).st_mode)
            captured["text"] = path.read_text(encoding="utf-8")
            captured["argv"] = " ".join(command)
            return FakeProc(0, '{"ok": true}')

        env = {
            "HTTP_PROXY": "http://svc:hunter2@10.0.0.1:8080",
            "NO_PROXY": "localhost",
            "AITOWN_LLM_BASE_URL": "https://llm.aitown.tv/v1",
            "AITOWN_LLM_API_KEY": "sk-live-secret",
        }
        with tempfile.TemporaryDirectory() as tmp:
            result = co.run_single_job(
                channel_number=12,
                prompt="tidy the mailbox",
                base_dir=Path(tmp) / "base",
                environ=env,
                character_email="ch0012@aitown.tv",
                egress_hint={
                    "homeSignupExitIp": "174.196.88.14",
                    "proxyRef": "socks5://127.0.0.1:1081",
                },
                env_file_dir=tmp,
                runner=runner,
            )
        self.assertTrue(result["ok"])
        self.assertEqual(captured["mode"], 0o600)
        self.assertIn("HTTP_PROXY=http://svc:hunter2@10.0.0.1:8080", captured["text"])
        self.assertIn("NO_PROXY=localhost", captured["text"])
        self.assertIn("AITOWN_LLM_API_KEY=sk-live-secret", captured["text"])
        self.assertIn("AITOWN_CHARACTER_EMAIL=ch0012@aitown.tv", captured["text"])
        self.assertIn("AITOWN_EGRESS_HINT=", captured["text"])
        # Zero secrets in the argv docker was handed, or in the printed preview.
        for secret in ("hunter2", "sk-live-secret"):
            self.assertNotIn(secret, captured["argv"])
            self.assertNotIn(secret, result["command"])
        for key in ("HTTP_PROXY", "AITOWN_LLM_API_KEY", "AITOWN_CHARACTER_EMAIL"):
            self.assertIn(key, result["env_file_keys"])
        # The 0600 temp file is gone after the run.
        self.assertFalse(captured["path"].exists())

    def test_env_file_removed_when_container_launch_fails(self):
        captured = {}

        def runner(command, **kwargs):
            captured["path"] = Path(command[command.index("--env-file") + 1])
            raise OSError("docker daemon unavailable")

        with tempfile.TemporaryDirectory() as tmp:
            result = co.run_single_job(
                channel_number=5,
                prompt="task",
                base_dir=Path(tmp) / "base",
                environ={"AITOWN_LLM_API_KEY": "sk-live-secret"},
                env_file_dir=tmp,
                runner=runner,
            )
        self.assertFalse(result["ok"])
        self.assertEqual(result["exit_code"], 126)
        self.assertFalse(captured["path"].exists())
        self.assertNotIn("sk-live-secret", result["error"])

    def test_dry_run_writes_no_env_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            result = co.run_single_job(
                channel_number=5,
                prompt="task",
                base_dir=Path(tmp) / "base",
                environ={"AITOWN_LLM_API_KEY": "sk-live-secret"},
                env_file_dir=tmp,
                dry_run=True,
            )
            self.assertEqual(os.listdir(tmp), [])
        self.assertTrue(result["dry_run"])
        self.assertIn("AITOWN_LLM_API_KEY", result["env_file_keys"])


class RunTests(unittest.TestCase):
    def test_dry_run_does_not_run_or_provision(self):
        runner = Recorder()
        with tempfile.TemporaryDirectory() as tmp:
            result = co.run_single_job(
                channel_number=110,
                prompt="summarize mail",
                base_dir=Path(tmp) / "base",
                dry_run=True,
                runner=runner,
            )
            self.assertFalse(Path(tmp, "base").exists())
        self.assertEqual(runner.calls, [])
        self.assertTrue(result["dry_run"])
        self.assertEqual(result["slug"], "ch0110")
        self.assertIn("docker run --rm", result["command"])

    def test_success_exit_zero(self):
        runner = Recorder(returncode=0, stdout="done")
        with tempfile.TemporaryDirectory() as tmp:
            result = co.run_single_job(
                channel_number=4, prompt="task", base_dir=tmp, runner=runner
            )
            self.assertTrue(Path(tmp, "ch0004", "work_dir").is_dir())
        self.assertTrue(result["ok"])
        self.assertEqual(result["exit_code"], 0)
        self.assertEqual(result["output"], "done")
        self.assertEqual(runner.kwargs[0]["timeout"], co.DEFAULT_TIMEOUT_SEC)

    def test_failure_exit_code_and_stderr(self):
        runner = Recorder(returncode=137, stderr="killed")
        with tempfile.TemporaryDirectory() as tmp:
            result = co.run_single_job(
                channel_number=4, prompt="task", base_dir=tmp, runner=runner
            )
        self.assertFalse(result["ok"])
        self.assertEqual(result["exit_code"], 137)
        self.assertEqual(result["error"], "killed")

    def test_timeout_maps_to_124(self):
        def boom(command, **kwargs):
            raise subprocess.TimeoutExpired(cmd=command, timeout=kwargs.get("timeout", 0))

        with tempfile.TemporaryDirectory() as tmp:
            result = co.run_single_job(
                channel_number=4, prompt="task", base_dir=tmp, runner=boom, timeout_sec=10
            )
        self.assertEqual(result["exit_code"], co.TIMEOUT_EXIT_CODE)
        self.assertIn("timed out", result["error"])

    def test_docker_missing(self):
        def boom(command, **kwargs):
            raise FileNotFoundError("docker")

        with tempfile.TemporaryDirectory() as tmp:
            result = co.run_single_job(
                channel_number=4, prompt="task", base_dir=tmp, runner=boom
            )
        self.assertEqual(result["exit_code"], 127)

    def test_secrets_scrubbed_from_output(self):
        secret = "adm1n-token-xyz"
        runner = Recorder(returncode=1, stderr=f"auth failed for {secret}")
        with tempfile.TemporaryDirectory() as tmp:
            result = co.run_single_job(
                channel_number=4, prompt="task", base_dir=tmp, runner=runner, secrets=(secret,)
            )
        self.assertNotIn(secret, result["error"])


class TokenAndUrlTests(unittest.TestCase):
    def test_token_file_0600(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "token"
            path.write_text("abc123", encoding="utf-8")
            os.chmod(path, 0o600)
            self.assertEqual(co.load_admin_token(path, environ={}), "abc123")

    def test_token_file_loose_perms_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "token"
            path.write_text("abc123", encoding="utf-8")
            os.chmod(path, 0o644)
            with self.assertRaises(co.UnconfiguredAdminTokenError):
                co.load_admin_token(path, environ={})

    def test_env_token_fallback(self):
        self.assertEqual(
            co.load_admin_token(None, environ={"AITOWN_ADMIN_TOKEN": "envtok"}), "envtok"
        )

    def test_missing_token_raises(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(co.UnconfiguredAdminTokenError):
                co.load_admin_token(None, environ={"HOME": tmp})

    def test_base_url_validation(self):
        self.assertEqual(co.validate_base_url("https://aitown.tv"), "https://aitown.tv")
        self.assertEqual(co.validate_base_url("http://127.0.0.1:3211"), "http://127.0.0.1:3211")
        with self.assertRaises(co.OrchestratorError):
            co.validate_base_url("http://aitown.tv")
        with self.assertRaises(co.OrchestratorError):
            co.validate_base_url("ftp://aitown.tv")


class PayloadTests(unittest.TestCase):
    def test_claim_payload(self):
        self.assertEqual(co.claim_payload(worker_id="spark"), {"workerId": "spark"})
        self.assertEqual(
            co.claim_payload(worker_id="spark", channel_number=110, max_concurrent=15),
            {"workerId": "spark", "channelNumber": 110, "maxConcurrent": 15},
        )

    def test_complete_payload(self):
        payload = co.complete_payload(
            channel_number=110, job_id="ch0110-job-0002", exit_code=0, output="ok", worker_id="spark"
        )
        self.assertEqual(
            payload,
            {
                "channelNumber": 110,
                "jobId": "ch0110-job-0002",
                "exitCode": 0,
                "output": "ok",
                "workerId": "spark",
            },
        )
        with self.assertRaises(co.InvalidJobError):
            co.complete_payload(channel_number=110, job_id="  ", exit_code=0)
        with self.assertRaises(co.InvalidJobError):
            co.complete_payload(channel_number=0, job_id="job", exit_code=0)


class MainTests(unittest.TestCase):
    def test_dry_run_cli_exits_zero_and_writes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = io.StringIO()
            with redirect_stdout(out):
                code = co.main(
                    ["--ch", "7", "--prompt", "say hi", "--dry-run", "--base-dir", tmp]
                )
            self.assertEqual(code, 0)
            self.assertEqual(os.listdir(tmp), [])
        self.assertIn("docker run", out.getvalue())
        self.assertIn("dry-run", out.getvalue())

    def test_missing_args_exits_two(self):
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(co.main([]), 2)
        self.assertIn("error:", err.getvalue())

    def test_claim_without_dry_run_requires_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            err = io.StringIO()
            with redirect_stderr(err):
                code = co.main(["--once"], environ={"HOME": tmp})
        self.assertEqual(code, 2)
        self.assertIn("admin token", err.getvalue())


class F2HardeningTests(unittest.TestCase):
    def test_no_proxy_auto_populated_and_deduplicated(self):
        env = {
            "HTTP_PROXY": "http://svc:hunter2@10.0.0.1:8080",
            "HTTPS_PROXY": "http://svc:hunter2@10.0.0.1:8080",
            "ALL_PROXY": "socks5://svc:hunter2@10.0.0.1:1080",
            "NO_PROXY": "localhost,internal.local,LOCALHOST",
            "AITOWN_LLM_BASE_URL": "http://172.17.0.1:18889/v1",
            "AITOWN_LLM_FALLBACK_BASE_URL": "https://api.mikee.ai/v1",
            "AITOWN_LLM_API_KEY": "sk-primary-test",
            "AITOWN_LLM_FALLBACK_API_KEY": "sk-fallback-test",
        }
        collected = co.collect_container_env(env, timeout_sec=120)
        self.assertEqual(
            collected["NO_PROXY"],
            "localhost,internal.local,172.17.0.1,api.mikee.ai,127.0.0.1,::1",
        )
        self.assertEqual(collected["no_proxy"], collected["NO_PROXY"])
        self.assertEqual(collected["ALL_PROXY"], env["ALL_PROXY"])
        # 120s timeout with fallback -> (120 - 20) // 2 = 50s
        self.assertEqual(collected["AITOWN_LLM_TIMEOUT_SEC"], "50")

    def test_aligned_llm_timeout_without_fallback(self):
        collected = co.collect_container_env(
            {"AITOWN_LLM_BASE_URL": "http://172.17.0.1:18889/v1"},
            timeout_sec=100,
        )
        self.assertEqual(collected["AITOWN_LLM_TIMEOUT_SEC"], "85")

    def test_default_token_file_enforces_0600(self):
        with tempfile.TemporaryDirectory() as tmp:
            token_path = Path(tmp) / ".aitown-admin-token"
            token_path.write_text("default-secret-tok\n", encoding="utf-8")
            os.chmod(token_path, 0o644)
            with self.assertRaises(co.UnconfiguredAdminTokenError):
                co.load_admin_token(None, environ={"HOME": tmp})
            os.chmod(token_path, 0o600)
            self.assertEqual(
                co.load_admin_token(None, environ={"HOME": tmp}),
                "default-secret-tok",
            )

    def test_unique_container_names_and_docker_rm_on_timeout_and_failure(self):
        paths = co.workspace_paths(42, "/tmp/base")
        cmd1 = co.build_docker_command(paths=paths, prompt="hi", job_id="ch0042-job-0001")
        cmd2 = co.build_docker_command(paths=paths, prompt="hi", job_id="ch0042-job-0001")
        name1 = cmd1[cmd1.index("--name") + 1]
        name2 = cmd2[cmd2.index("--name") + 1]
        self.assertTrue(name1.startswith("aitown-ch0042-ch0042-job-0001-"))
        self.assertNotEqual(name1, name2)

        calls: list[list[str]] = []

        def timeout_then_rm(command, **kwargs):
            calls.append(list(command))
            if command[:2] == ["docker", "run"]:
                raise subprocess.TimeoutExpired(cmd=command, timeout=kwargs.get("timeout", 10))
            return FakeProc(0, "", "")

        with tempfile.TemporaryDirectory() as tmp:
            res = co.run_single_job(
                channel_number=42,
                prompt="check",
                base_dir=tmp,
                timeout_sec=10,
                job_id="job-9",
                runner=timeout_then_rm,
            )
        self.assertEqual(res["exit_code"], co.TIMEOUT_EXIT_CODE)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[1], ["docker", "rm", "-f", res["container_name"]])

        fail_calls: list[list[str]] = []

        def fail_then_rm(command, **kwargs):
            fail_calls.append(list(command))
            if command[:2] == ["docker", "run"]:
                return FakeProc(137, "", "oom")
            return FakeProc(0, "", "")

        with tempfile.TemporaryDirectory() as tmp:
            res_fail = co.run_single_job(
                channel_number=42,
                prompt="check",
                base_dir=tmp,
                job_id="job-10",
                runner=fail_then_rm,
            )
        self.assertEqual(res_fail["exit_code"], 137)
        self.assertEqual(fail_calls[1], ["docker", "rm", "-f", res_fail["container_name"]])

    def test_add_host_gateway_flag_and_network_none_guard(self):
        paths = co.workspace_paths(7, "/tmp/base")
        cmd = co.build_docker_command(
            paths=paths, prompt="hi", network_enabled=True, add_host_gateway=True
        )
        idx = cmd.index("--add-host")
        self.assertEqual(cmd[idx + 1], "host.docker.internal:host-gateway")

        cmd_no_net = co.build_docker_command(
            paths=paths, prompt="hi", network_enabled=False, add_host_gateway=True
        )
        self.assertIn("--network=none", cmd_no_net)
        self.assertNotIn("--add-host", cmd_no_net)

    def test_mem_available_gate_and_concurrency_clamping(self):
        with tempfile.TemporaryDirectory() as tmp:
            mem_ok = Path(tmp) / "meminfo_ok"
            mem_ok.write_text("MemTotal: 16384000 kB\nMemAvailable: 6291456 kB\n", encoding="utf-8")
            self.assertEqual(co.read_mem_available_bytes(mem_ok), 6291456 * 1024)
            self.assertEqual(co.effective_concurrency(1, meminfo_path=mem_ok), (2, None))
            self.assertEqual(co.effective_concurrency(3, meminfo_path=mem_ok), (3, None))
            self.assertEqual(co.effective_concurrency(15, meminfo_path=mem_ok), (4, None))

            mem_low = Path(tmp) / "meminfo_low"
            mem_low.write_text("MemTotal: 16384000 kB\nMemAvailable: 4194304 kB\n", encoding="utf-8")
            cap, reason = co.effective_concurrency(4, meminfo_path=mem_low)
            self.assertEqual(cap, 0)
            self.assertIn("4096 MiB", reason or "")

            # Absent /proc/meminfo (e.g. macOS) still clamps safely to 2..4
            self.assertEqual(
                co.effective_concurrency(10, meminfo_path=Path(tmp) / "missing"),
                (4, None),
            )

    def test_require_llm_fail_closed_on_missing_url_or_dry_run(self):
        runner = Recorder(returncode=0, stdout='{"ok": true}')
        with tempfile.TemporaryDirectory() as tmp:
            res = co.run_single_job(
                channel_number=5,
                prompt="check",
                base_dir=tmp,
                environ={},
                require_llm=True,
                runner=runner,
            )
        self.assertFalse(res["ok"])
        self.assertEqual(res["exit_code"], 1)
        self.assertIn("AITOWN_LLM_BASE_URL is required", res["error"])
        self.assertEqual(runner.calls, [])

        dry_stdout_runner = Recorder(
            returncode=0,
            stdout=json.dumps({"mode": "task", "ok": True, "dryRun": True}),
        )
        with tempfile.TemporaryDirectory() as tmp:
            res2 = co.run_single_job(
                channel_number=5,
                prompt="check",
                base_dir=tmp,
                environ={"AITOWN_LLM_BASE_URL": "http://172.17.0.1:18889/v1"},
                require_llm=True,
                runner=dry_stdout_runner,
            )
        self.assertFalse(res2["ok"])
        self.assertEqual(res2["exit_code"], 1)
        self.assertIn("dryRun=true", res2["error"])

    def test_task_runner_script_live_default_model_header_and_fallback(self):
        requests_seen: list[dict] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length).decode("utf-8")
                body = json.loads(raw)
                requests_seen.append({
                    "path": self.path,
                    "priority": self.headers.get("X-Spark-Priority"),
                    "auth": self.headers.get("Authorization"),
                    "model": body.get("model"),
                })
                if self.path.startswith("/primary"):
                    self.send_response(503)
                    self.end_headers()
                    self.wfile.write(b"parked")
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(
                    json.dumps({"choices": [{"message": {"content": "hello from fallback"}}]}).encode("utf-8")
                )

            def log_message(self, format, *args):  # noqa: A002
                return

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            env = {
                **os.environ,
                "A0_PROMPT": "summarize status",
                "AITOWN_LLM_BASE_URL": f"http://127.0.0.1:{port}/primary",
                "AITOWN_LLM_API_KEY": "pk-test",
                "AITOWN_LLM_FALLBACK_BASE_URL": f"http://127.0.0.1:{port}/fallback",
                "AITOWN_LLM_FALLBACK_API_KEY": "fk-test",
            }
            env.pop("AITOWN_LLM_MODEL", None)
            proc = subprocess.run(
                [sys.executable, "-c", co.TASK_RUNNER_SCRIPT],
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout.strip())
            self.assertTrue(out["ok"])
            self.assertFalse(out["dryRun"])
            self.assertTrue(out["fallbackUsed"])
            self.assertEqual(out["model"], "RadixArk/Qwen3.8-Flash-Next-NVFP4")
            self.assertEqual(out["content"], "hello from fallback")
            self.assertIsInstance(out["latencyMs"], int)
            self.assertIsNone(out["errorKind"])
            self.assertEqual(len(requests_seen), 2)
            self.assertEqual(requests_seen[0]["priority"], "batch")
            self.assertEqual(requests_seen[0]["model"], "RadixArk/Qwen3.8-Flash-Next-NVFP4")
            self.assertEqual(requests_seen[1]["priority"], "batch")
            self.assertEqual(requests_seen[1]["auth"], "Bearer fk-test")

            # Missing base URL with AITOWN_REQUIRE_LLM=1 fails closed (exit 1)
            env_req = {**os.environ, "A0_PROMPT": "hi", "AITOWN_REQUIRE_LLM": "1"}
            env_req.pop("AITOWN_LLM_BASE_URL", None)
            proc_fail = subprocess.run(
                [sys.executable, "-c", co.TASK_RUNNER_SCRIPT],
                env=env_req,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(proc_fail.returncode, 1)
            fail_out = json.loads(proc_fail.stdout.strip())
            self.assertFalse(fail_out["ok"])
            self.assertEqual(fail_out["errorKind"], "not_configured")
        finally:
            server.shutdown()
            server.server_close()

    def test_claim_and_run_once_mem_gate_and_telemetry(self):
        posted: list[tuple[str, dict]] = []

        class FakeClient:
            def __init__(self, fail_telemetry: bool = False):
                self.fail_telemetry = fail_telemetry

            def claim(self, **kwargs):
                posted.append(("/admin-api/computer/claim", kwargs))
                return {
                    "ok": True,
                    "job": {
                        "jobId": "ch0012-job-0001",
                        "channelNumber": 12,
                        "prompt": "check mail",
                        "mode": "task",
                        "memoryMb": 256,
                        "timeoutSec": 60,
                    },
                }

            def complete(self, **kwargs):
                posted.append(("/admin-api/computer/complete", kwargs))
                return {"ok": True}

            def record_llm_telemetry(self, payload):
                posted.append(("/admin-api/llm/telemetry", dict(payload)))
                if self.fail_telemetry:
                    raise urllib.error.URLError("telemetry unavailable")
                return {"ok": True}

        # MemAvailable <= 4 GiB defers without calling claim
        deferred = co.claim_and_run_once(
            FakeClient(),
            worker_id="w1",
            mem_available_bytes=3 * 1024 * 1024 * 1024,
        )
        self.assertTrue(deferred["ok"])
        self.assertFalse(deferred["claimed"])
        self.assertTrue(deferred["deferred"])
        self.assertEqual(posted, [])

        # MemAvailable > 4 GiB claims with clamped max_concurrent and emits telemetry
        task_json = json.dumps({
            "mode": "task",
            "ok": True,
            "dryRun": False,
            "model": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
            "latencyMs": 321,
            "fallbackUsed": False,
            "errorKind": None,
            "content": "done",
        })
        runner = Recorder(returncode=0, stdout=task_json)
        with tempfile.TemporaryDirectory() as tmp:
            res = co.claim_and_run_once(
                FakeClient(fail_telemetry=True),
                worker_id="w1",
                base_dir=tmp,
                environ={"AITOWN_LLM_BASE_URL": "http://172.17.0.1:18889/v1"},
                runner=runner,
                require_llm=True,
                add_host_gateway=True,
                max_concurrent=15,
                mem_available_bytes=6 * 1024 * 1024 * 1024,
            )
        self.assertTrue(res["ok"])
        self.assertTrue(res["claimed"])
        self.assertEqual(posted[0][0], "/admin-api/computer/claim")
        self.assertEqual(posted[0][1]["max_concurrent"], 4)
        self.assertEqual(posted[1][0], "/admin-api/computer/complete")
        self.assertEqual(posted[2][0], "/admin-api/llm/telemetry")
        self.assertEqual(posted[2][1]["source"], "computer_worker")
        self.assertEqual(posted[2][1]["tier"], "bridge")
        self.assertEqual(posted[2][1]["latencyMs"], 321)

    def test_computer_client_record_llm_telemetry_post(self):
        seen: list[tuple[str, str, dict]] = []

        class FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return b'{"ok": true, "id": "t1"}'

        def fake_opener(req, timeout=30):
            seen.append((req.full_url, req.get_header("X-admin-token"), json.loads(req.data.decode("utf-8"))))
            return FakeResp()

        client = co.ComputerClient("https://aitown.tv", "tok-123", opener=fake_opener)
        resp = client.record_llm_telemetry({
            "source": "computer_worker",
            "tier": "bridge",
            "model": "RadixArk/Qwen3.8-Flash-Next-NVFP4",
            "latencyMs": 144,
            "fallbackUsed": False,
            "ok": True,
            "channelNumber": 12,
        })
        self.assertTrue(resp["ok"])
        self.assertEqual(seen[0][0], "https://aitown.tv/admin-api/llm/telemetry")
        self.assertEqual(seen[0][1], "tok-123")
        self.assertEqual(seen[0][2]["latencyMs"], 144)

    def test_daemon_loop_drains_waits_and_exits_on_stop_event(self):
        stop_event = threading.Event()
        wait_calls: list[float] = []
        orig_wait = stop_event.wait

        def spy_wait(timeout=None):
            wait_calls.append(float(timeout or 0))
            stop_event.set()
            return True

        stop_event.wait = spy_wait  # type: ignore[method-assign]
        claims = iter([
            {"ok": True, "job": {"jobId": "j1", "channelNumber": 5, "prompt": "hi", "mode": "task"}},
            {"ok": True, "job": None, "reason": "empty"},
        ])

        class DaemonClient:
            def claim(self, **kwargs):
                return next(claims)

            def complete(self, **kwargs):
                return {"ok": True}

            def record_llm_telemetry(self, payload):
                return {"ok": True}

        runner = Recorder(returncode=0, stdout='{"mode":"task","ok":true,"dryRun":false,"latencyMs":10}')
        with tempfile.TemporaryDirectory() as tmp:
            out = io.StringIO()
            with redirect_stdout(out):
                rc = co.run_daemon_loop(
                    DaemonClient(),  # type: ignore[arg-type]
                    worker_id="daemon-1",
                    base_dir=tmp,
                    environ={"AITOWN_LLM_BASE_URL": "http://172.17.0.1:18889/v1"},
                    runner=runner,
                    interval_sec=15,
                    stop_event=stop_event,
                    mem_available_bytes=8 * 1024 * 1024 * 1024,
                )
        self.assertEqual(rc, 0)
        # First iteration claimed=True so no wait; second iteration claimed=False so waited 15s then exited
        self.assertEqual(wait_calls, [15.0])
        self.assertEqual(len(runner.calls), 1)

    def test_ipv6_no_proxy_bypass_with_live_proxy_trap(self):
        # Bracketed IPv6 in NO_PROXY normalizes cleanly without duplicates
        self.assertEqual(
            co.build_no_proxy_value(
                {"NO_PROXY": "[::1],localhost"}, ["http://[::1]:18888/v1"]
            ),
            "::1,localhost,127.0.0.1",
        )

        proxy_hits: list[dict] = []
        llm_hits: list[dict] = []

        class ProxyTrapHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                proxy_hits.append({"path": self.path, "headers": dict(self.headers)})
                self.send_response(501)
                self.end_headers()

            def do_CONNECT(self):  # noqa: N802
                proxy_hits.append({"path": self.path, "method": "CONNECT"})
                self.send_response(501)
                self.end_headers()

            def log_message(self, format, *args):  # noqa: A002
                return

        class Ipv6LlmHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length") or "0")
                _ = self.rfile.read(length)
                llm_hits.append({
                    "path": self.path,
                    "auth": self.headers.get("Authorization"),
                })
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(
                    json.dumps({"choices": [{"message": {"content": "ipv6 direct ok"}}]}).encode("utf-8")
                )

            def log_message(self, format, *args):  # noqa: A002
                return

        class Ipv6Server(http.server.HTTPServer):
            address_family = socket.AF_INET6

        proxy_server = http.server.HTTPServer(("127.0.0.1", 0), ProxyTrapHandler)
        llm_server = Ipv6Server(("::1", 0), Ipv6LlmHandler)
        proxy_port = proxy_server.server_address[1]
        llm_port = llm_server.server_address[1]
        t_proxy = threading.Thread(target=proxy_server.serve_forever, daemon=True)
        t_llm = threading.Thread(target=llm_server.serve_forever, daemon=True)
        t_proxy.start()
        t_llm.start()
        try:
            proxy_url = f"http://proxyuser:proxypass@127.0.0.1:{proxy_port}"
            env = {
                "PATH": os.environ.get("PATH", ""),
                "A0_PROMPT": "ipv6 proxy bypass check",
                "AITOWN_LLM_BASE_URL": f"http://[::1]:{llm_port}/v1",
                "AITOWN_LLM_API_KEY": "sk-secret-api-key-12345",
                "HTTP_PROXY": proxy_url,
                "HTTPS_PROXY": proxy_url,
                "ALL_PROXY": proxy_url,
                "http_proxy": proxy_url,
                "https_proxy": proxy_url,
                "all_proxy": proxy_url,
                "NO_PROXY": "::1,127.0.0.1",
                "no_proxy": "::1,127.0.0.1",
            }
            proc = subprocess.run(
                [sys.executable, "-c", co.TASK_RUNNER_SCRIPT],
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout.strip())
            self.assertTrue(out["ok"])
            self.assertEqual(out["content"], "ipv6 direct ok")
            self.assertEqual(proxy_hits, [])
            self.assertEqual(len(llm_hits), 1)
            self.assertEqual(llm_hits[0]["auth"], "Bearer sk-secret-api-key-12345")
        finally:
            proxy_server.shutdown()
            proxy_server.server_close()
            llm_server.shutdown()
            llm_server.server_close()

    def test_task_runner_malformed_choices_and_http_exception_fallback(self):
        class MalformedOrFallbackHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length") or "0")
                _ = self.rfile.read(length)
                if self.path.startswith("/malformed"):
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(
                        json.dumps({"choices": [{"message": "string-not-dict"}]}).encode("utf-8")
                    )
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(
                    json.dumps({"choices": [{"message": {"content": "recovered ok"}}]}).encode("utf-8")
                )

            def log_message(self, format, *args):  # noqa: A002
                return

        http_srv = http.server.HTTPServer(("127.0.0.1", 0), MalformedOrFallbackHandler)
        http_port = http_srv.server_address[1]
        t_http = threading.Thread(target=http_srv.serve_forever, daemon=True)
        t_http.start()

        # Raw TCP server that sends HTTP 200 headers with Content-Length: 100 then drops mid-body (IncompleteRead)
        drop_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        drop_sock.bind(("127.0.0.1", 0))
        drop_sock.listen(4)
        drop_port = drop_sock.getsockname()[1]
        stop_drop = threading.Event()

        def serve_drops():
            drop_sock.settimeout(0.2)
            while not stop_drop.is_set():
                try:
                    conn, _ = drop_sock.accept()
                except TimeoutError:
                    continue
                except OSError:
                    break
                try:
                    _ = conn.recv(4096)
                    conn.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"partial":')
                finally:
                    conn.close()

        t_drop = threading.Thread(target=serve_drops, daemon=True)
        t_drop.start()
        try:
            # 1. Malformed primary -> fallback succeeds
            proc_mal = subprocess.run(
                [sys.executable, "-c", co.TASK_RUNNER_SCRIPT],
                env={
                    "PATH": os.environ.get("PATH", ""),
                    "A0_PROMPT": "test malformed",
                    "AITOWN_LLM_BASE_URL": f"http://127.0.0.1:{http_port}/malformed",
                    "AITOWN_LLM_FALLBACK_BASE_URL": f"http://127.0.0.1:{http_port}/fallback",
                },
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(proc_mal.returncode, 0, proc_mal.stderr)
            out_mal = json.loads(proc_mal.stdout.strip())
            self.assertTrue(out_mal["ok"])
            self.assertTrue(out_mal["fallbackUsed"])
            self.assertEqual(out_mal["content"], "recovered ok")

            # 2. Malformed primary without fallback -> exits 1 with valid JSON & invalid_response
            proc_mal_no_fb = subprocess.run(
                [sys.executable, "-c", co.TASK_RUNNER_SCRIPT],
                env={
                    "PATH": os.environ.get("PATH", ""),
                    "A0_PROMPT": "test malformed no fallback",
                    "AITOWN_LLM_BASE_URL": f"http://127.0.0.1:{http_port}/malformed",
                },
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(proc_mal_no_fb.returncode, 1)
            out_mal_no_fb = json.loads(proc_mal_no_fb.stdout.strip())
            self.assertFalse(out_mal_no_fb["ok"])
            self.assertEqual(out_mal_no_fb["errorKind"], "invalid_response")

            # 3. Mid-response HTTP drop (http.client.IncompleteRead) -> fallback succeeds
            proc_drop = subprocess.run(
                [sys.executable, "-c", co.TASK_RUNNER_SCRIPT],
                env={
                    "PATH": os.environ.get("PATH", ""),
                    "A0_PROMPT": "test http drop",
                    "AITOWN_LLM_BASE_URL": f"http://127.0.0.1:{drop_port}/v1",
                    "AITOWN_LLM_FALLBACK_BASE_URL": f"http://127.0.0.1:{http_port}/fallback",
                },
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(proc_drop.returncode, 0, proc_drop.stderr)
            out_drop = json.loads(proc_drop.stdout.strip())
            self.assertTrue(out_drop["ok"])
            self.assertTrue(out_drop["fallbackUsed"])
            self.assertEqual(out_drop["content"], "recovered ok")
        finally:
            stop_drop.set()
            drop_sock.close()
            http_srv.shutdown()
            http_srv.server_close()

    def test_require_llm_pre_docker_telemetry_error_kind_not_configured(self):
        runner = Recorder(returncode=0, stdout='{"ok": true}')
        with tempfile.TemporaryDirectory() as tmp:
            res = co.run_single_job(
                channel_number=9,
                prompt="check",
                base_dir=tmp,
                environ={},
                require_llm=True,
                runner=runner,
            )
        self.assertFalse(res["ok"])
        self.assertEqual(res["task_meta"]["errorKind"], "not_configured")
        telemetry = co._build_worker_telemetry_payload(res, environ={})
        self.assertEqual(telemetry["errorKind"], "not_configured")
        self.assertFalse(telemetry["ok"])


class MindSyncF4Tests(unittest.TestCase):
    def test_render_and_write_identity_md_strips_all_secrets(self):
        seed = {
            "channelNumber": 110,
            "chId": "ch0110",
            "name": "Maya Lin",
            "hubSlug": "ballantyne",
            "role": "Graphic Designer",
            "currentGoal": "Sketch the courtyard mural",
            "voiceProfile": {
                "casing": "mixed",
                "lengthStyle": "medium",
                "password": "forbidden-voice-pw",
            },
            "personaMarkdown": "# Maya\nQuiet studio artist.\n\n## Secrets\n- vault-secret-110\n\n## Habits\n- Morning drip coffee",
            "characterfile": {
                "bio": ["Lives in Ballantyne"],
                "lore": ["Designed the neighborhood map"],
                "knowledge": ["Knows every espresso bar"],
                "style": {"all": ["warm", "concise"], "chat": ["asks follow-up questions"]},
                "secrets": ["cf-secret-110"],
                "totpSecret": "JBSWY3DPEHPK3P110",
            },
            "recentMemories": [
                {"kind": "observation", "text": "Tried oat cortado at Not Just Coffee", "importance": 6, "placeName": "Not Just Coffee"},
            ],
            "relationships": [
                {"targetChannel": 111, "targetName": "Caleb", "label": "neighbor", "affinity": 78, "familiarity": 65},
            ],
            "password": "seed-pw-leak",
            "appPassword": "seed-app-pw-leak",
            "oauthRefreshToken": "seed-oauth-leak",
            "iccid": "890126000000000110",
            "lpaUri": "LPA:1$smdp$code",
            "imei": "356938035640110",
            "confirmationCode": "CONF123",
            "matchingId": "MATCH123",
            "proxyPassword": "proxypass110",
            "secrets": ["top-level-secret"],
        }
        md = co.render_identity_markdown(seed)
        self.assertIn("# Maya Lin (ch0110)", md)
        self.assertIn("ballantyne", md)
        self.assertIn("Graphic Designer", md)
        self.assertIn("Sketch the courtyard mural", md)
        self.assertIn("Quiet studio artist.", md)
        self.assertIn("Morning drip coffee", md)
        self.assertIn("Lives in Ballantyne", md)
        self.assertIn("Not Just Coffee", md)
        self.assertIn("Caleb", md)
        for leaked in (
            "vault-secret-110",
            "cf-secret-110",
            "forbidden-voice-pw",
            "JBSWY3DPEHPK3P110",
            "seed-pw-leak",
            "seed-app-pw-leak",
            "seed-oauth-leak",
            "890126000000000110",
            "LPA:1$smdp$code",
            "356938035640110",
            "CONF123",
            "MATCH123",
            "proxypass110",
            "top-level-secret",
        ):
            self.assertNotIn(leaked, md)

        with tempfile.TemporaryDirectory() as tmp:
            kdir = Path(tmp) / "ch0110" / "knowledge"
            id_path = co.write_identity_file(kdir, seed)
            self.assertEqual(id_path, kdir / "IDENTITY.md")
            self.assertEqual(stat.S_IMODE(os.stat(kdir).st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(os.stat(id_path).st_mode), 0o600)
            self.assertEqual(id_path.read_text(encoding="utf-8"), md)

    def test_dry_run_does_not_write_identity_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = co.run_single_job(
                channel_number=110,
                prompt="check",
                base_dir=tmp,
                identity_seed={"channelNumber": 110, "name": "Maya Lin"},
                dry_run=True,
            )
            self.assertTrue(res["dry_run"])
            self.assertFalse((Path(tmp) / "ch0110" / "knowledge" / "IDENTITY.md").exists())

    def test_task_runner_reads_bounded_identity_md_into_system_context(self):
        seen_messages: list[list[dict]] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length") or "0")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                seen_messages.append(body["messages"])
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(
                    json.dumps({"choices": [{"message": {"content": "in character ok"}}]}).encode("utf-8")
                )

            def log_message(self, format, *args):  # noqa: A002
                return

        srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                id_file = Path(tmp) / "IDENTITY.md"
                id_file.write_text("# Maya Lin (ch0110)\n" + ("X" * 5000), encoding="utf-8")
                env = {
                    "PATH": os.environ.get("PATH", ""),
                    "A0_PROMPT": "morning check",
                    "AITOWN_LLM_BASE_URL": f"http://127.0.0.1:{port}/v1",
                    "AITOWN_IDENTITY_PATH": str(id_file),
                }
                proc = subprocess.run(
                    [sys.executable, "-c", co.TASK_RUNNER_SCRIPT],
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                sys_msg = seen_messages[0][0]["content"]
                self.assertIn("Never publish, post, or send anything externally.", sys_msg)
                self.assertIn("# Maya Lin (ch0110)", sys_msg)
                self.assertLess(len(sys_msg), 4300)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_extract_memory_writebacks_and_complete_roundtrip(self):
        fenced = (
            "Walked around Ballantyne.\n"
            "```json\n"
            '{"memoryWritebacks": ['
            '{"kind": "observation", "text": "  Patio busy at noon  ", "importance": 6, "placeName": "Not Just Coffee"}, '
            '{"kind": "unknown_kind", "text": "   ", "importance": 5}'
            "]}\n"
            "```"
        )
        res = {"task_meta": {"content": fenced}}
        with tempfile.TemporaryDirectory() as tmp:
            mem_dir = Path(tmp) / "memory"
            mem_dir.mkdir()
            (mem_dir / "writebacks.json").write_text(
                json.dumps({"memoryWritebacks": [{"kind": "reflection", "text": "Morning light helps", "importance": 99}]}),
                encoding="utf-8",
            )
            wb = co.extract_memory_writebacks(res, memory_dir=mem_dir)
        self.assertEqual(len(wb), 2)
        self.assertEqual(wb[0], {"kind": "observation", "text": "Patio busy at noon", "importance": 6, "placeName": "Not Just Coffee"})
        self.assertEqual(wb[1], {"kind": "reflection", "text": "Morning light helps", "importance": 10})

        # Bounds check: > 20 items and > 500 chars
        many = [{"kind": "event", "text": f"ev-{i}-" + ("z" * 600), "importance": 0} for i in range(30)]
        bounded = co.normalize_memory_writebacks(many)
        self.assertEqual(len(bounded), 20)
        self.assertEqual(len(bounded[0]["text"]), 500)
        self.assertEqual(bounded[0]["importance"], 1)

        # complete_payload omits memoryWritebacks when None/empty, includes when present
        p_empty = co.complete_payload(channel_number=110, job_id="j1", exit_code=0, memory_writebacks=[])
        self.assertNotIn("memoryWritebacks", p_empty)
        p_with = co.complete_payload(channel_number=110, job_id="j1", exit_code=0, memory_writebacks=wb)
        self.assertEqual(p_with["memoryWritebacks"], wb)

        # claim_and_run_once writes IDENTITY.md and forwards memoryWritebacks
        posted: list[tuple[str, dict]] = []

        class RoundtripClient:
            def claim(self, **kwargs):
                return {
                    "ok": True,
                    "job": {
                        "jobId": "ch0110-job-0001",
                        "channelNumber": 110,
                        "prompt": "morning walk",
                        "mode": "task",
                        "identitySeed": {"channelNumber": 110, "chId": "ch0110", "name": "Maya Lin"},
                    },
                }

            def complete(self, **kwargs):
                posted.append(("complete", kwargs))
                return {"ok": True}

            def record_llm_telemetry(self, payload):
                return {"ok": True}

        runner = Recorder(
            returncode=0,
            stdout=json.dumps({"mode": "task", "ok": True, "dryRun": False, "latencyMs": 12, "content": fenced}),
        )
        with tempfile.TemporaryDirectory() as tmp:
            out = co.claim_and_run_once(
                RoundtripClient(),  # type: ignore[arg-type]
                worker_id="w1",
                base_dir=tmp,
                environ={"AITOWN_LLM_BASE_URL": "http://127.0.0.1:18888/v1"},
                runner=runner,
                mem_available_bytes=8 * 1024 * 1024 * 1024,
            )
            self.assertTrue(out["ok"])
            self.assertTrue((Path(tmp) / "ch0110" / "knowledge" / "IDENTITY.md").is_file())
        self.assertEqual(len(posted), 1)
        self.assertEqual(posted[0][1]["memory_writebacks"][0]["text"], "Patio busy at noon")

    def test_stale_writebacks_json_not_replayed_across_consecutive_jobs(self):
        posted: list[dict] = []
        claims = iter([
            {
                "ok": True,
                "job": {
                    "jobId": "ch0110-job-0001",
                    "channelNumber": 110,
                    "prompt": "job 1",
                    "mode": "task",
                },
            },
            {
                "ok": True,
                "job": {
                    "jobId": "ch0110-job-0002",
                    "channelNumber": 110,
                    "prompt": "job 2",
                    "mode": "task",
                },
            },
        ])

        class TwoJobClient:
            def claim(self, **kwargs):
                return next(claims)

            def complete(self, **kwargs):
                posted.append(kwargs)
                return {"ok": True}

            def record_llm_telemetry(self, payload):
                return {"ok": True}

        with tempfile.TemporaryDirectory() as tmp:
            mem_dir = Path(tmp) / "ch0110" / "memory"

            def runner(command, **kwargs):
                if any("job 1" in arg for arg in command):
                    (mem_dir / "writebacks.json").write_text(
                        json.dumps([{"kind": "observation", "text": "Job 1 only memory", "importance": 6}]),
                        encoding="utf-8",
                    )
                    return FakeProc(0, json.dumps({"mode": "task", "ok": True, "dryRun": False, "content": "ok1"}))
                # Job 2 writes nothing to writebacks.json
                return FakeProc(0, json.dumps({"mode": "task", "ok": True, "dryRun": False, "content": "ok2"}))

            out1 = co.claim_and_run_once(
                TwoJobClient(),  # type: ignore[arg-type]
                worker_id="w1",
                base_dir=tmp,
                environ={"AITOWN_LLM_BASE_URL": "http://127.0.0.1:18888/v1"},
                runner=runner,
                mem_available_bytes=8 * 1024 * 1024 * 1024,
            )
            self.assertTrue(out1["ok"])
            self.assertFalse((mem_dir / "writebacks.json").exists())

            out2 = co.claim_and_run_once(
                TwoJobClient(),  # type: ignore[arg-type]
                worker_id="w1",
                base_dir=tmp,
                environ={"AITOWN_LLM_BASE_URL": "http://127.0.0.1:18888/v1"},
                runner=runner,
                mem_available_bytes=8 * 1024 * 1024 * 1024,
            )
            self.assertTrue(out2["ok"])
            self.assertEqual(len(posted), 2)
            self.assertEqual(posted[0]["memory_writebacks"][0]["text"], "Job 1 only memory")
            self.assertIsNone(posted[1].get("memory_writebacks"))

            # Pre-existing stale writebacks.json is preserved on dry_run=True and cleared on live run_single_job
            stale = mem_dir / "writebacks.json"
            stale.write_text(json.dumps([{"text": "stale"}]), encoding="utf-8")
            co.run_single_job(channel_number=110, prompt="dry", base_dir=tmp, dry_run=True)
            self.assertTrue(stale.exists())

            saw_stale_during_container = {}

            def check_clean_runner(command, **kwargs):
                saw_stale_during_container["exists"] = stale.exists()
                return FakeProc(0, json.dumps({"mode": "task", "ok": True, "dryRun": False, "content": "ok"}))

            co.run_single_job(
                channel_number=110,
                prompt="live",
                base_dir=tmp,
                environ={"AITOWN_LLM_BASE_URL": "http://127.0.0.1:18888/v1"},
                runner=check_clean_runner,
            )
            self.assertFalse(saw_stale_during_container["exists"])

    def test_render_identity_markdown_convex_relationship_other_name(self):
        seed = {
            "channelNumber": 110,
            "chId": "ch0110",
            "name": "Caleb Vance",
            "relationships": [
                {
                    "otherIdx": 2,
                    "otherName": "Maya Lin",
                    "label": "Close Friend",
                    "affinity": 84,
                    "familiarity": 72,
                    "summary": "Met at Tryon Roastery",
                },
                {
                    "otherIdx": 5,
                    "label": "acquaintance",
                },
            ],
        }
        md = co.render_identity_markdown(seed)
        self.assertIn("- Maya Lin (Close Friend) affinity=84 familiarity=72: Met at Tryon Roastery", md)
        self.assertIn("- idx:5 (acquaintance)", md)

    def test_parse_writebacks_from_prose_with_nested_json_before_key(self):
        prose = (
            "Here is the summary:\n"
            '{"meta": {"step": 1}, "memoryWritebacks": '
            '[{"kind": "observation", "text": "Fresh insight", "importance": 7}]}\n'
            "All done."
        )
        wb = co.extract_memory_writebacks({"task_meta": {"content": prose}})
        self.assertEqual(wb, [{"kind": "observation", "text": "Fresh insight", "importance": 7}])


class ProxyResolverF5Tests(unittest.TestCase):
    def test_resolve_character_proxy_lookup_order_and_env_injection(self):
        with tempfile.TemporaryDirectory() as tmp:
            pm = Path(tmp) / "proxy-map.json"
            pm.write_text(
                json.dumps({
                    "110": "socks5://u1:pw110@10.0.0.10:1080",
                    "ch0111": {"proxyUrl": "http://u2:pw111@10.0.0.11:3128"},
                    "ref-442": {"proxyEndpoint": "https://u3:pw442@10.0.0.12:8443"},
                    "default": "http://udef:pwdef@10.0.0.99:8080",
                }),
                encoding="utf-8",
            )
            os.chmod(pm, 0o600)
            env = {
                "AITOWN_PROXY_MAP_FILE": str(pm),
                "AITOWN_LLM_BASE_URL": "https://api.mikee.ai/v1",
            }
            self.assertEqual(
                co.resolve_character_proxy(110, env),
                "socks5://u1:pw110@10.0.0.10:1080",
            )
            self.assertEqual(
                co.resolve_character_proxy(111, env),
                "http://u2:pw111@10.0.0.11:3128",
            )
            self.assertEqual(
                co.resolve_character_proxy(442, env, egress_hint={"proxyRef": "ref-442"}),
                "https://u3:pw442@10.0.0.12:8443",
            )
            self.assertEqual(
                co.resolve_character_proxy(999, env),
                "http://udef:pwdef@10.0.0.99:8080",
            )

            collected = co.collect_container_env(env, channel_number=110)
            self.assertEqual(collected["HTTP_PROXY"], "socks5://u1:pw110@10.0.0.10:1080")
            self.assertEqual(collected["HTTPS_PROXY"], "socks5://u1:pw110@10.0.0.10:1080")
            self.assertEqual(collected["ALL_PROXY"], "socks5://u1:pw110@10.0.0.10:1080")
            self.assertIn("api.mikee.ai", collected["NO_PROXY"])
            self.assertIn("127.0.0.1", collected["NO_PROXY"])

    def test_proxy_map_loose_perms_rejected_even_on_dry_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            pm = Path(tmp) / "proxy-map.json"
            pm.write_text(json.dumps({"110": "http://u1:pw123@10.0.0.2:3128"}), encoding="utf-8")
            for bad_mode in (0o644, 0o700):
                with self.subTest(mode=oct(bad_mode)):
                    os.chmod(pm, bad_mode)
                    err = io.StringIO()
                    with redirect_stderr(err):
                        code = co.main(
                            ["--ch", "110", "--prompt", "check", "--dry-run"],
                            environ={"AITOWN_PROXY_MAP_FILE": str(pm)},
                        )
                    self.assertEqual(code, 2)
                    self.assertIn("0600", err.getvalue())
                    self.assertNotIn("pw123", err.getvalue())

    def test_proxy_map_rejects_bad_scheme_and_newlines(self):
        with tempfile.TemporaryDirectory() as tmp:
            pm = Path(tmp) / "proxy-map.json"
            pm.write_text(
                json.dumps({"110": "ftp://u1:pw@10.0.0.2:21", "111": "http://u1:pw\n@10.0.0.2:3128"}),
                encoding="utf-8",
            )
            os.chmod(pm, 0o600)
            with self.assertRaises(co.OrchestratorError):
                co.resolve_character_proxy(110, {"AITOWN_PROXY_MAP_FILE": str(pm)})
            with self.assertRaises(co.InvalidJobError):
                co.resolve_character_proxy(111, {"AITOWN_PROXY_MAP_FILE": str(pm)})

    def test_proxy_credential_redaction_preserves_userinfo_mask_and_scrubs_pw(self):
        proxy_url = "http://u1:pw123@10.0.0.2:3128"
        runner = Recorder(returncode=1, stderr=f"container error echoing secret: {proxy_url}")
        with tempfile.TemporaryDirectory() as tmp:
            pm = Path(tmp) / "proxy-map.json"
            pm.write_text(json.dumps({"110": proxy_url}), encoding="utf-8")
            os.chmod(pm, 0o600)
            res = co.run_single_job(
                channel_number=110,
                prompt="check",
                base_dir=Path(tmp) / "ws",
                environ={
                    "AITOWN_PROXY_MAP_FILE": str(pm),
                    "AITOWN_LLM_BASE_URL": "https://api.mikee.ai/v1",
                },
                runner=runner,
            )
        self.assertFalse(res["ok"])
        self.assertIn("***:***", res["error"])
        self.assertNotIn("pw123", res["error"])
        self.assertNotIn("pw123", res["command"])

    def test_hub_area_residential_proxy_template_expands_sticky_session(self):
        with tempfile.TemporaryDirectory() as tmp:
            pm = Path(tmp) / "residential-proxies.json"
            pm.write_text(
                json.dumps(
                    {
                        "hub:ballantyne": {
                            "ipClass": "residential_home",
                            "hubSlug": "ballantyne",
                            "state": "NC",
                            "url": "socks5h://u-{state}-{city}-{session}:pw99@res.example:1080",
                        }
                    }
                ),
                encoding="utf-8",
            )
            os.chmod(pm, 0o600)
            url = co.resolve_character_proxy(
                110,
                {"AITOWN_PROXY_MAP_FILE": str(pm)},
                hub_slug="ballantyne",
                require_area_match=True,
            )
        self.assertEqual(url, "socks5h://u-nc-charlotte-aitown_ch0110:pw99@res.example:1080")

    def test_hub_area_proxy_rejects_datacenter_ipclass_and_cross_state_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            pm = Path(tmp) / "residential-proxies.json"
            pm.write_text(
                json.dumps(
                    {
                        "hub:ballantyne": {
                            "ipClass": "datacenter",
                            "state": "NC",
                            "url": "http://u:p@dc.example:8080",
                        },
                        "ch0110": {
                            "ipClass": "residential_home",
                            "state": "SC",
                            "url": "http://u:p@sc.example:8080",
                        },
                    }
                ),
                encoding="utf-8",
            )
            os.chmod(pm, 0o600)
            with self.assertRaises(co.OrchestratorError) as dc_err:
                co.resolve_character_proxy(
                    111,
                    {"AITOWN_PROXY_MAP_FILE": str(pm)},
                    hub_slug="ballantyne",
                    require_area_match=True,
                )
            self.assertIn("non-residential", str(dc_err.exception))
            with self.assertRaises(co.OrchestratorError) as st_err:
                co.resolve_character_proxy(
                    110,
                    {"AITOWN_PROXY_MAP_FILE": str(pm)},
                    hub_slug="ballantyne",
                    require_area_match=True,
                )
            self.assertIn("state 'SC' does not match", str(st_err.exception))

    def test_require_area_proxy_fails_closed_for_networked_jobs_but_allows_offline_jobs(self):
        runner = Recorder(returncode=0, stdout="OFFLINE_OK")
        with tempfile.TemporaryDirectory() as tmp:
            blocked = co.run_single_job(
                channel_number=110,
                prompt="echo hi",
                mode="shell",
                base_dir=Path(tmp) / "ws",
                network_enabled=True,
                hub_slug="ballantyne",
                environ={"AITOWN_REQUIRE_AREA_PROXY": "1"},
                runner=runner,
            )
            self.assertFalse(blocked["ok"])
            self.assertIn("missing area-matched residential proxy", blocked["error"])
            self.assertEqual(len(runner.calls), 0)

            offline = co.run_single_job(
                channel_number=110,
                prompt="echo hi",
                mode="shell",
                base_dir=Path(tmp) / "ws",
                network_enabled=False,
                hub_slug="ballantyne",
                environ={"AITOWN_REQUIRE_AREA_PROXY": "1"},
                runner=runner,
            )
            self.assertTrue(offline["ok"])
            self.assertEqual(len(runner.calls), 1)
            self.assertIn("--network=none", runner.calls[0])


if __name__ == "__main__":
    unittest.main()
