import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from memobranch import Client, MemoryErrorResponse

BASE = Path(__file__).resolve().parents[1]


class ClientTest(unittest.TestCase):
    def test_local_turn(self):
        (BASE / ".scratch").mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=BASE / ".scratch") as folder:
            root = Path(folder) / "test vault"
            subprocess.run(["node", BASE / "dist/cli.js", "init", root], check=True, capture_output=True)
            tenant = json.loads((root / "agent-memory.json").read_text())["tenantId"]
            library = BASE / "dist/index.js"
            reader = Client(root, library=library, tenant=tenant)
            writer = Client(root, library=library, tenant=tenant, write=True)
            other = Client(root, library=library, tenant="wrong", write=True)
            with self.assertRaises(PermissionError):
                reader.capture("private")
            with self.assertRaises(MemoryErrorResponse):
                other.capture("private")
            with self.assertRaises(MemoryErrorResponse):
                other.recall("private")
            with self.assertRaises(ZeroDivisionError):
                writer.turn("Atlas", lambda *_: 1 / 0, capture=True)
            self.assertEqual(writer.turn("Atlas", lambda *_: "测试"), ("测试", None))
            oversized = "答" * 70000
            calls = []
            def long_reply(prompt, context):
                calls.append(prompt)
                return oversized
            answer, status = writer.turn("Atlas", long_reply, capture=True)
            self.assertEqual(answer, oversized)
            self.assertEqual(status, {"status": "not_saved", "reason": "too_large"})
            self.assertEqual(calls, ["Atlas"])
            answer, status = writer.turn("Atlas", lambda *_: "\ud800", capture=True)
            self.assertEqual(answer, "\ud800")
            self.assertEqual(status, {"status": "not_saved", "reason": "invalid_unicode"})
            config_file = root / "agent-memory.json"
            config = json.loads(config_file.read_text())
            config["limits"]["maxContentCharacters"] = 1000
            config_file.write_text(json.dumps(config))
            answer, status = writer.turn("Atlas", lambda *_: "a" * 1001, capture=True)
            self.assertEqual(answer, "a" * 1001)
            self.assertEqual(status, {"status": "not_saved", "reason": "too_large"})
            self.assertFalse(list((root / "evidence").rglob("*.md")))
            def respond(prompt, context):
                self.assertEqual(context, "")
                return "测试"
            _, first = writer.turn("Atlas", respond, capture=True)
            _, retry = writer.turn("Atlas", respond, capture=True)
            self.assertTrue(retry["duplicate"])
            self.assertEqual(first["evidenceId"], retry["evidenceId"])
            self.assertEqual(first["candidates"], [])
            self.assertEqual(reader.recall("Atlas")["text"], "")
            self.assertIsInstance(reader.explain("Atlas"), dict)
            self.assertEqual(len(list((root / "evidence").rglob("*.md"))), 1)


if __name__ == "__main__":
    unittest.main()
