"""Exercise the launcher only against a synthetic temp profile and a fake CLI."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("host_smoke", Path(__file__).with_name("antigravity-host-smoke.py"))
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)


@unittest.skipUnless(os.name == "nt", "Windows config locking and native wrapper")
class HostSmokeTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        self.config = self.root / "config.json"
        self.original = b'\xef\xbb\xbf{ "other":true }\r\n'
        self.config.write_bytes(self.original)
        self.node = shutil.which("node.exe")
        self.args = host.parse_args(["send", "--project-id", "00000000-0000-4000-8000-000000000001",
                                     "--conversation-id", "00000000-0000-4000-8000-000000000002",
                                     "--operation-id", "test-1", "--prompt", host.PROMPTS[0]])

    def run_probe(self, wait):
        return host.run(self.args, self.config, self.root, self.node, wait)

    def test_restores_bytes_after_host_decorates_own_entry_and_suppresses_retry(self):
        def host_update(directory, until):
            doc = json.loads(self.config.read_bytes())
            name, entry = next(iter(doc["sidecars"].items()))
            self.assertEqual(entry["projectId"], self.args.project_id)
            entry.update(schemaVersion=2, projectId="host-generated-value")
            self.config.write_bytes(host.encode(doc))
            manifest = json.loads((self.root / "sidecars" / name / "sidecar.json").read_bytes())
            self.assertEqual(manifest["restart_policy"], "never")
            self.assertEqual(manifest["args"][-4:], ["send", str(directory), self.args.conversation_id, "test-1"])
            return "host_timeout"
        self.assertEqual(self.run_probe(host_update), {"status": "host_timeout", "cleanup": "original_bytes"})
        self.assertEqual(self.config.read_bytes(), self.original)
        self.assertEqual(list((self.root / "sidecars").iterdir()), [])
        self.assertEqual(self.run_probe(host_update)["status"], "already_attempted")

    def test_preserves_unrelated_edits_on_interrupt(self):
        def host_update(directory, until):
            doc = json.loads(self.config.read_bytes())
            doc.update(schemaVersion=7, changedInApp=4)
            doc["sidecars"]["another"] = {"enabled": False}
            self.config.write_bytes(host.encode(doc))
            raise KeyboardInterrupt
        self.assertEqual(self.run_probe(host_update), {"status": "interrupted", "cleanup": "merged"})
        self.assertEqual(json.loads(self.config.read_bytes()), {
            "other": True, "schemaVersion": 7, "changedInApp": 4, "sidecars": {"another": {"enabled": False}},
        })
        self.assertFalse(any(self.root.glob("deskduo-ag-qa-*/permit")))
        self.assertEqual(list((self.root / "sidecars").iterdir()), [])

    def test_fake_host_invokes_generated_runner_and_writes_only_receipt(self):
        expected = "Use a file reading tool to read the README file in this test project then reply only with the Chinese word for apple"
        self.args = host.parse_args(["send", "--project-id", self.args.project_id, "--conversation-id",
                                     self.args.conversation_id, "--operation-id", "read-1", "--prompt", expected])
        def fake_host(directory, until):
            manifest = next((self.root / "sidecars").glob("*/sidecar.json"))
            doc = json.loads(manifest.read_bytes())
            (self.root / "agentapi.cmd").write_text(
                "@echo off\n@echo simulated private output\n"
                'if "%~1"=="--help" exit /b 0\n'
                'if NOT "%~1"=="send-message" exit /b 1\n'
                f'if NOT "%~2"=="{self.args.conversation_id}" exit /b 1\n'
                f'if NOT "%~3"=="{expected}" exit /b 1\n'
                'exit /b 0\n')
            env = {key: value for key, value in os.environ.items() if key.upper() != "PATH"}
            env["PATH"] = str(self.root)
            env["TEMP"] = env["TMP"] = str(self.root)
            result = subprocess.run([doc["command"], *doc["args"]], capture_output=True, env=env, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout + result.stderr, b"")
            return host.wait_receipt(directory, until)
        self.assertEqual(self.run_probe(fake_host), {"status": "cli_accepted", "cleanup": "original_bytes"})

    def test_windows_edit_lock_excludes_other_writers(self):
        with host.open_config(self.config):
            with self.assertRaises(OSError):
                self.config.write_bytes(b"other")
        self.assertEqual(self.config.read_bytes(), self.original)


if __name__ == "__main__":
    unittest.main()
