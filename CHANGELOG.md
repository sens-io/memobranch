# Changelog

## Unreleased

- The npm `mcp` subcommand now defaults to recall, expansion, history and capture. Set `AMEM_MCP_PROFILE=full` to retain advanced tools. The standalone MCP executable keeps its existing default.
- Add a three-tool inspection profile, documented inputs and structured outputs alongside existing text results.

## 1.2.1

- English keyword searches now find memories that end in a period or an ellipsis. Searching for `Chinese` and `Chinese.` returns the same lexical matches and scores. Dots inside names and versions such as `api.example.test` and `v1.2.3` stay significant.
- Wiki search ignores sentence punctuation around single keywords such as `AtlasStore` and `O'Reilly`. Multi-word phrases and Chinese queries keep their existing behavior.
- On the first search, MemoBranch rebuilds older search indexes from Markdown. Existing vaults need no manual migration. The original files and Git history stay unchanged.

## 1.2.0

### Keep project memory current

- [Check Git evidence](docs/project-memory.md) when a branch or linked worktree changes. Review a claim against two versions of a file and cite the version that matches the active checkout.
- [Hand off a task](docs/handoff.md) to another agent. The recipient can see what changed since the handoff and which steps still need verification.
- [Test project memory](docs/project-checks.md) against required claims, forbidden text and citations. Compare a pending Wiki edit with the approved answers before applying it.
- [Review affected knowledge](docs/project-inbox.md) by source change. Subscribe to recurring questions, inspect dependencies and prepare updates immediately or through a background job.
- [Choose how much context to read](docs/context-layers.md). Expand a short reference after checking current access and evidence. Use the offline demo to check the local MCP client.
- [Verify a procedure](docs/validated-experience.md#attach-a-code-review) against reviewed code and test results. [Exchange linked Wiki pages](docs/wiki-bundle.md) as Markdown and review returned edits before approving them.

### Upgrade notes

- Existing vaults need no migration. Project checks use committed documents from a checkout selected with `AMEM_PROJECT_ROOT`. Private handoffs, subscriptions and queued work use the existing `AMEM_MASTER_KEY`.
- Full context remains the default. Exported Markdown is plaintext. Withdrawing access cannot remove a copy that a reader has saved.

## 1.1.1

- Add MCP Registry metadata and a stdio launcher via the `mcp` subcommand. Existing standalone MCP binaries remain available.
- Add a separate Glama inspection image with a disposable read-only vault.

## 1.1.0

### Try it locally

- Open a disposable Atlas vault with `memobranch demo`. The demo uses synthetic records and quotes sources offline.
- Manage a persistent vault with the [local Web console](docs/demo.md). Review candidates and Wiki changes, inspect provenance and see operation counts with full administrator access.

### Agent workflows

- Preview and verify project setup for [Claude Code, Codex, Cursor and OpenClaw](docs/integrations.md). Automatic recall and capture require separate opt-in.
- Use [context budgets](docs/knowledge-workflows.md), [feedback-based ranking](docs/adaptive-recall.md) and [recall replay](docs/recall-debug.md) to inspect why a record was selected.
- Propose changes in [encrypted memory branches](docs/memory-branches.md), review competing edits and explicitly merge approved plans. Explore dependencies and prior revisions in the [knowledge graph](docs/knowledge-graph.md).
- Import [web documents](docs/public-web-import.md) or [PDFs](docs/pdf-import.md), [sync local sources](docs/source-sync.md) and [exchange notes with Obsidian](docs/note-exchange.md). Review evidence before promoting knowledge.
- Share selected [fixed versions](docs/pinned-shared-wiki.md) locally, through [remote Git or a self-hosted read service](docs/cloud-sharing.md). Saving an independent copy requires separate approval.
- Compare [retained revisions](docs/wiki-revision-views.md), [effective dates](docs/effective-time.md) and [observed availability](docs/knowledge-availability.md). Test proposed procedures against [held-out tasks](docs/validated-experience.md) before exporting skills.

### Operations and upgrade notes

- Unreadable operation statistics are preserved until repaired. Shared Git cache initialization ignores global hooks.
- Node.js 20+ and Git are required. Keep existing vault backups and master keys. [Encrypted compilation jobs](docs/wiki-jobs.md) and memory branches need the vault master key. Stop workers and follow the job cleanup instructions before downgrading.
- The [Python adapter](https://github.com/sens-io/memobranch/tree/main/python), [Compose setup](docs/compose.md) and [evaluation runner](evaluation/README.md) use the source checkout. The synthetic evaluation does not establish live model accuracy or costs. Windows runtime verification remains outstanding.
