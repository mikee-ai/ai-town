#!/usr/bin/env python3
"""Unit tests for scripts/computer_orchestrator.py (US-006)."""

from __future__ import annotations

import io
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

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


if __name__ == "__main__":
    unittest.main()
