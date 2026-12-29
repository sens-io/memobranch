"""Local MemoBranch bindings. Only the host chooses executable and library paths."""
import json
import os
from pathlib import Path
import subprocess


class MemoryErrorResponse(RuntimeError):
    pass


class Client:
    def __init__(self, root, *, library, tenant, write=False, node="node"):
        if not isinstance(tenant, str) or not tenant.strip() or type(write) is not bool:
            raise ValueError("Explicit tenant and boolean write policy required")
        self._root = str(Path(root).resolve(strict=True))
        self._library = str(Path(library).resolve(strict=True))
        self._tenant = tenant.strip()
        self._write = write
        self._node = node

    def _call(self, action, text, limit=12000):
        if not isinstance(text, str) or not text.strip() or len(text.encode()) > 200000:
            raise ValueError("Expected nonempty text up to 200000 UTF-8 bytes")
        if type(limit) is not int or not 1 <= limit <= 120000:
            raise ValueError("Invalid character budget")
        env = dict(os.environ, AMEM_ACTOR_ID="python", AMEM_ACTOR_NAME="Python",
                   AMEM_TENANT_ID=self._tenant, AMEM_MAX_SENSITIVITY="internal",
                   AMEM_ALLOWED_SCOPES="project,public",
                   AMEM_PERMISSIONS="read,write" if self._write else "read")
        request = dict(root=self._root, library=self._library, action=action, text=text, limit=limit)
        try:
            result = subprocess.run([self._node, str(Path(__file__).with_name("bridge.mjs"))],
                                    input=json.dumps(request).encode(), stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, env=env, timeout=60)
            data = json.loads(result.stdout)
        except (OSError, subprocess.TimeoutExpired, ValueError):
            raise MemoryErrorResponse("Bridge unavailable or interrupted. Check history before retrying writes.") from None
        if result.returncode:
            raise MemoryErrorResponse(data.get("failure", "OPERATION_FAILED"))
        return data

    def recall(self, query, *, max_characters=12000):
        return self._call("recall", query, max_characters)

    def explain(self, query):
        return self._call("explain", query)

    def capture(self, text):
        if not self._write:
            raise PermissionError("Evidence capture disabled")
        return self._call("capture", text)

    def turn(self, prompt, respond, *, capture=False):
        """Pass approved context separately to respond(prompt, context)."""
        if type(capture) is not bool or (capture and not self._write):
            raise PermissionError("Invalid capture policy")
        answer = respond(prompt, self.recall(prompt)["text"])
        if not isinstance(answer, str) or not answer.strip():
            raise ValueError("Expected a completed text response")
        if not capture:
            return answer, None
        payload = json.dumps([prompt, answer], ensure_ascii=False)
        try:
            if len(payload.encode()) > 200000:
                return answer, {"status": "not_saved", "reason": "too_large"}
        except UnicodeEncodeError:
            return answer, {"status": "not_saved", "reason": "invalid_unicode"}
        try:
            receipt = self.capture(payload)
        except MemoryErrorResponse as exc:
            if exc.args == ("CONTENT_TOO_LARGE",):
                return answer, {"status": "not_saved", "reason": "too_large"}
            raise
        return answer, receipt
