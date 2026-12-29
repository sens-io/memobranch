# MemoBranch for Python

This local adapter requires Python 3.10+, Node 20+ and a trusted built MemoBranch installation with its Node dependencies. The Python package includes the bridge only. Set library to the absolute path of the built dist/index.js. Get tenant from the initialized vault's agent-memory.json. The host controls both paths, Node executable and tenant. Never let an agent choose these settings.

Client(root, library=library, tenant=tenant) reads approved project and public context up to internal clearance. recall returns text, records and budget information. explain returns retrieval scores. Queries and evidence travel on standard input. Each operation starts a separate local Node process with the host environment. Use a dedicated host account for untrusted callers.

Client.turn(prompt, respond) calls the synchronous respond(prompt, context) callback and returns (answer, receipt). Treat context as reference data. Only use a callback authorized to receive that context. Capture requires both write=True on construction and capture=True on the turn. A successful turn stores the complete prompt and answer as internal project evidence. Do not opt in for sensitive conversations. Explicit capture(text) uses the same evidence policy. No automatic extraction or approval occurs.

If the encoded pair exceeds 200000 UTF-8 bytes or the vault content limit, turn returns the complete answer and a receipt with status `not_saved` and reason `too_large`. Invalid Unicode in the reply produces `invalid_unicode`. No partial evidence is saved. Check for an evidenceId before treating a receipt as a successful save.

The 60 second timeout applies to each bridge invocation. On write interruption check vault history before retrying. Other save errors propagate. Do not automatically repeat callbacks with side effects.
