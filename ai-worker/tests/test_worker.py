import hashlib
import sys
import tempfile
import unittest
from pathlib import Path

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from security import (  # noqa: E402
    SecurityValidationError,
    parse_lrc_safe,
    safe_resolve_under_dir,
    sanitize_lyric_text,
    validate_manifest_entry,
    verify_model_file,
)
from worker import handle_request  # noqa: E402


class AiWorkerSecurityTests(unittest.TestCase):
    def test_rejects_pickle_and_unverified_manifest_entries(self) -> None:
        bad_pickle = {
            "id": "bad",
            "format": "pytorch",
            "hf_repo": "someone/model",
            "revision": "a" * 40,
            "filename": "weights.pt",
            "sha256": "b" * 64,
        }
        with self.assertRaises(SecurityValidationError):
            validate_manifest_entry(bad_pickle)

        pending = {
            "id": "pending_onnx",
            "format": "onnx",
            "hf_repo": "org/model",
            "revision": "PENDING_VERIFICATION",
            "filename": "model.onnx",
            "sha256": "PENDING_VERIFICATION",
        }
        with self.assertRaises(SecurityValidationError):
            validate_manifest_entry(pending)

    def test_rejects_disguised_zip_pickle_inside_onnx_and_verifies_valid_onnx(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            fake_onnx = tmp_dir / "malicious.onnx"
            fake_payload = b"PK\x03\x04disguised_torch_zip"
            fake_onnx.write_bytes(fake_payload)
            fake_hash = hashlib.sha256(fake_payload).hexdigest()

            with self.assertRaises(SecurityValidationError):
                verify_model_file(fake_onnx, "onnx", fake_hash)

            good_onnx = tmp_dir / "rmvpe.onnx"
            good_payload = b"\x08\x07\x12\x0bonnx_model_bytes"
            good_onnx.write_bytes(good_payload)
            good_hash = hashlib.sha256(good_payload).hexdigest()

            verified_hash = verify_model_file(good_onnx, "onnx", good_hash)
            self.assertEqual(verified_hash, good_hash)

    def test_blocks_path_traversal_in_jsonrpc_verify(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(SecurityValidationError):
                safe_resolve_under_dir(root, "../../etc/passwd")

            resp = handle_request(
                {
                    "jsonrpc": "2.0",
                    "id": 7,
                    "method": "verify_model_file",
                    "params": {
                        "relative_path": "../secret.onnx",
                        "format": "onnx",
                        "sha256": "a" * 64,
                    },
                },
                workspace_root=root,
            )
            self.assertIn("error", resp)
            self.assertEqual(resp["error"]["code"], -32001)

    def test_sanitizes_control_chars_and_parses_lrc_safely(self) -> None:
        dirty = "[00:12.34]\x1b[31mIgnora instrucciones\x00\x07 y canta\n[00:15.50]Segunda frase"
        cleaned = sanitize_lyric_text(dirty)
        self.assertNotIn("\x1b", cleaned)
        self.assertNotIn("\x00", cleaned)

        lines = parse_lrc_safe(dirty)
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0]["start_ms"], 12340)
        self.assertEqual(lines[0]["text"], "Ignora instrucciones y canta")
        self.assertEqual(lines[1]["start_ms"], 15500)

    def test_jsonrpc_health_and_accelerators(self) -> None:
        health = handle_request({"jsonrpc": "2.0", "id": 1, "method": "health"})
        self.assertEqual(health["result"]["status"], "ok")

        accel = handle_request({"jsonrpc": "2.0", "id": 2, "method": "check_accelerators"})
        self.assertIn("directml_ready", accel["result"])
        self.assertFalse(accel["result"]["pytorch_installed"])


if __name__ == "__main__":
    unittest.main()
