# Read less, then check the original

With the default `full` level, a record fits in full or is left out. Select a different `detail` in the SDK, MCP or DeepSeek Harness, use `--detail` with recall or context in the CLI, or open the project panel in Web.

| Level | Returned for each eligible record |
| --- | --- |
| `auto` | A full record if possible, then an overview, then a neutral index entry |
| `overview` | Topic together with **all** conditions, uncertainties, validity and source references, or just an index if these cannot fit |
| `index` | Type, scope and an opaque record reference only |

A topic can describe a conditional rule. Always expand before applying it. Read the JSON records separated by a blank line in `text`. Compact text-only context may also include a `project-notice` object with a message about withheld references. Compact results do not repeat their bodies in the normal full-result arrays. The budget includes separators and lists levels and omissions. Neither character nor token limits permit partial instructions. A compact result may still be too large.

Pass one `reference` to `MemoryVault.expand`, the CLI expand action or `memory_expand` in MCP or DeepSeek Harness. The response contains a complete record or a budget status. The client must have current read permission and repeat any private-data opt-in. A reference identifies this vault, tenant, actor, record revision and contents. When bound to a [project](project-memory.md), it also identifies the checkout revision. Switching commits, changing the record or losing access can require a fresh recall. Compact reads and expansion enforce Git checks even when project preview is enabled. Expired and revoked records cannot be expanded.

## Is the client working?

* The demo's `--check-client` runs a local MCP client against a temporary vault. Success means two approved entries were selected, the first expanded and the pending-only query returned no results. It reports no record text. It never opens a hosted model.
* For an existing [setup](integrations.md), the optional `--query` on verify runs a read-only index search and attempts one expansion through the generated server entry. `--max-chars` sets the budget. Its `recall` field distinguishes a project issue, an empty search, insufficient space and successful selection. `bound` indicates that Git checking is configured. Check `referencesChanged` for records held back. The probe is an explicit test, not evidence of an automatic trigger. Use a non-sensitive query because arguments may remain in shell history.
* Enable `AMEM_HOOK_DIAGNOSTICS=1` in a Codex or Claude Code hook environment to see a reason on standard error, without the query or records. `delivered` means the hook emitted references. It cannot prove the model used them. `off`, `ignored-event`, `project-mismatch`, `budget`, `no-match`, `project` and `unavailable` distinguish common causes. If the client never starts the hook there will be no event.
* Use `AMEM_CONTEXT_DETAIL` for these hooks or `automaticContextDetail` for automatic DeepSeek Harness context. Automatic reads keep their existing access restrictions. Expand with the **same actor**. The default stays `full`.
