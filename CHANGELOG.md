# Changelog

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
