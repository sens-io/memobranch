# Continue a project task

Select **任务交接** in the local Web console or use the library method `MemoryVault.handoff`. Both clients need the same vault, [bound Git checkout](project-memory.md) or a linked worktree, and the same host-managed `AMEM_MASTER_KEY`. Keep this key out of project configuration and Agent requests. Use distinct host identities, such as `codex` and `claude-code`. A reader needs permission to read internal project information in this tenant. The author also needs write permission to save or withdraw a task. A read-only client can receive it.

## One short task

For CLI save, use a local JSON file with only the following fields. Choose the recipient explicitly. Omit confidential content. Include only project-relative paths. The host reads committed file identities and checks for uncommitted changes without storing a diff.

```json
{
  "recipient": "claude-code",
  "goal": "Complete the Atlas port migration",
  "constraints": ["Keep the main checkout on 4100", "No permission to publish"],
  "progress": [{"step": "Start verification", "state": "interrupted"}],
  "paths": ["guide.md", "test/start.ts"],
  "pending": ["Check the new port on the development branch"],
  "next": "Review the startup configuration and retry the local test",
  "ttlHours": 24
}
```

The `handoff` CLI actions are `save` (file and explicit confirmation), `list`, `resume` (selected ID), and `discard` (ID and confirmation). Under MCP and DeepSeek Harness, the `memory_handoff` tool takes one `request` object with `action`. For save, add the fields above and `confirm` set to true. For discard, supply `id` and `confirm` set to true. Use the same object directly in the JavaScript SDK. Tool availability depends on the host's project binding.

## Read the result

- `reported` contains the previous session's own account. Each step can be requested, started, completed, failed or interrupted. A result string does not prove execution.
- `observed` compares branch, project and vault commits, file identities and an overall working tree flag. Optional `validations` holds selected project or public experience validation evidence IDs. The reader verifies the stored report, its proposal and sources. A failed report remains a failed report. A stale or no longer accessible validation is counted as unavailable and its prior result is withheld. Task progress remains readable until its own expiry. These host checks do not establish broader correctness.
- `drift` separates changed commits and files, dirty working trees and missing committed paths. A missing file has no verified contents. Check local edits yourself. Resuming never authorizes actions, executes instructions or approves knowledge.

Only the sender and recipient may select an unexpired task through this interface. Access is enforced by the trusted local host, which supplies the actor. A machine administrator who can change the host configuration is outside that boundary. Encrypted records under `.amem/handoffs` stay out of Git and normal recall. Lifetime is 1 to 168 hours, default 24. Expired entries disappear from reads and are removed on the next confirmed save. A sender can withdraw an active task. Canonical cryptographic erasure clears these local copies too. Already copied text cannot be recalled.
