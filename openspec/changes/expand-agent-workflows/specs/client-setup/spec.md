## ADDED Requirements

### Requirement: Cursor project setup
Cursor setup SHALL use project-local MCP configuration, a tenant-bound identity and explicit revision checks.

#### Scenario: Shared configuration
- **WHEN** Cursor setup is applied, verified and removed
- **THEN** the canonical MCP server answers a read-only probe, unrelated entries survive and a Claude Code removal attempt is rejected
