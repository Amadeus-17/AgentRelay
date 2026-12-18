import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
import uuid
from unittest.mock import patch


NAME = Path(__file__).with_name("qa-setup.py")
spec = importlib.util.spec_from_file_location("qa_setup", NAME)
qa = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qa)


class SetupTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.home = self.root / "fake-home"
        self.home.mkdir()
        self.host = self.home / "config.json"
        self.initial = b'{ "legacy": {"untouched":true}, "sidecars": {"other": {"enabled":true}} }\n'
        self.host.write_bytes(self.initial)
        lease_root = self.root / "deskduo-ag-qa-test"
        self.project = lease_root / "test workspace"
        self.project.mkdir(parents=True)
        self.state = lease_root / "state"
        self.originals = {}
        self.project_id = str(uuid.uuid4())
        self.hooks = self.project / ".agents" / "hooks.json"

    def install(self):
        workspace, state = qa.checked_paths(self.project, self.state, self.root)
        self.config = qa.setup(self.host, workspace, state, self.project_id,
                               "test workspace", sys.executable, 60, self.originals)
        self.owner = qa.load_doc((self.state / "registration.json").read_bytes())
        self.manifest = self.home / "sidecars" / self.owner["name"] / "sidecar.json"
        return self.owner["name"]

    def test_merge_and_cleanup_restore_exact_original_bytes(self):
        self.hooks.parent.mkdir()
        original = b'\xef\xbb\xbf{"prior":{"Stop":[]}}\r\n'
        self.hooks.write_bytes(original)
        name = self.install()
        cfg = qa.load_doc(self.host.read_bytes())
        cfg["sidecars"][name]["hostMetadata"] = 10
        self.host.write_bytes(qa.encode(cfg))
        hooks = qa.load_doc(self.hooks.read_bytes())
        self.assertEqual(hooks["prior"], {"Stop": []})
        self.assertEqual(json.loads(self.manifest.read_bytes())["restart_policy"], "never")
        self.assertTrue(qa.uninstall(self.host, self.project, self.state, self.originals))
        self.assertEqual(self.host.read_bytes(), self.initial)
        self.assertEqual(self.hooks.read_bytes(), original)
        self.assertFalse(self.manifest.exists())
        self.assertFalse((self.state / "permit.json").exists())
        self.assertFalse(qa.uninstall(self.host, self.project, self.state))

    def test_manual_uninstall_removes_only_owned_configuration(self):
        name = self.install()
        host = qa.load_doc(self.host.read_bytes())
        host["sidecars"][name]["auto"] = True
        host["during"] = 9
        self.host.write_bytes(qa.encode(host))
        hooks = qa.load_doc(self.hooks.read_bytes())
        hooks["later"] = {"Stop": []}
        self.hooks.write_bytes(qa.encode(hooks))
        qa.uninstall(self.host, self.project, self.state)
        self.assertEqual(qa.load_doc(self.hooks.read_bytes()), {"later": {"Stop": []}})
        host["sidecars"].pop(name)
        self.assertEqual(qa.load_doc(self.host.read_bytes()), host)
        self.assertFalse(self.manifest.exists())

    def test_separates_only_temporary_workspaces_and_state(self):
        with self.assertRaises(ValueError):
            qa.checked_paths(self.home, self.state, self.root)
        with self.assertRaises(ValueError):
            qa.checked_paths(self.project, self.project / "state", self.root)

    def test_retries_while_the_host_releases_the_empty_sidecar_directory(self):
        self.install()
        owned_directory = self.manifest.parent
        real_rmdir = Path.rmdir
        attempts = 0

        def release_on_second_try(pathname):
            nonlocal attempts
            if pathname == owned_directory:
                attempts += 1
                if attempts == 1:
                    self.assertFalse(self.hooks.exists())
                    problem = PermissionError("Sidecar still has the directory open")
                    problem.winerror = 32
                    raise problem
            return real_rmdir(pathname)

        with patch.object(Path, "rmdir", release_on_second_try):
            self.assertTrue(qa.uninstall(self.host, self.project, self.state, self.originals))
        self.assertEqual(attempts, 2)
        self.assertEqual(self.host.read_bytes(), self.initial)
        self.assertFalse(owned_directory.exists())


if __name__ == "__main__":
    unittest.main()

