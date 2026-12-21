import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock


SPEC = importlib.util.spec_from_file_location(
    "configure_huawei_auth", Path(__file__).with_name("configure-huawei-auth.py")
)
CONFIG = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CONFIG)
VALUES = {
    "HUAWEI_CLIENT_ID": "test-client-id",
    "HUAWEI_CLIENT_SECRET": '"test-client-secret"',
}


class ConfigureHuaweiAuthTest(unittest.TestCase):
    def test_preserves_unrelated_configuration_and_is_idempotent(self):
        original = "# env\r\nDATABASE_URL=local\r\nHUAWEI_CLIENT_ID=old\r\nJWT_SECRET=local"
        updated = CONFIG.update_env(original, VALUES)
        self.assertIn("# env\r\nDATABASE_URL=local\r\n", updated)
        self.assertIn("HUAWEI_CLIENT_ID=test-client-id\r\n", updated)
        self.assertIn("JWT_SECRET=local\n", updated)
        self.assertIn('HUAWEI_CLIENT_SECRET="test-client-secret"\n', updated)
        self.assertEqual(CONFIG.update_env(updated, VALUES), updated)

    def test_refuses_missing_credentials(self):
        with self.assertRaises(ValueError):
            CONFIG.validate_credentials({"HUAWEI_CLIENT_ID": "test-client-id"})

    def test_creates_backup_and_updates_only_requested_properties(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / ".env"
            original = b"JWT_SECRET=unchanged\nHUAWEI_CLIENT_ID=old\n"
            target.write_bytes(original)
            with mock.patch.object(CONFIG.os, "geteuid", return_value=target.stat().st_uid, create=True):
                with contextlib.redirect_stdout(io.StringIO()):
                    CONFIG.apply_credentials(target, VALUES)
                    CONFIG.apply_credentials(target, VALUES)
            backups = list(target.parent.glob(".env.huawei-backup-*"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(backups[0].read_bytes(), original)
            self.assertIn("JWT_SECRET=unchanged", target.read_text(encoding="utf-8"))
            self.assertEqual(CONFIG.read_credentials(target), VALUES)

    def test_transfers_only_huawei_properties_over_ssh_stdin(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / ".env"
            source.write_text(
                "JWT_SECRET=not-transferred\n"
                + "\n".join(f"{key}={value}" for key, value in VALUES.items()),
                encoding="utf-8",
            )
            args = ["configure-huawei-auth.py", "--host", "test.example", "--source", str(source)]
            with mock.patch.object(CONFIG.sys, "argv", args), mock.patch.object(CONFIG.subprocess, "run") as run:
                CONFIG.main()
            command = run.call_args.args[0]
            self.assertTrue("StrictHostKeyChecking=yes" in command)
            self.assertNotIn("test-client-secret", " ".join(command))
            self.assertNotIn("not-transferred", " ".join(command))
            self.assertEqual(json.loads(run.call_args.kwargs["input"]), VALUES)


if __name__ == "__main__":
    unittest.main()
