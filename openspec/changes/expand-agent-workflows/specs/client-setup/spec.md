## ADDED Requirements

### Requirement: OpenClaw setup
OpenClaw setup SHALL require an explicit configuration path and manage only the owned mcp.servers.memobranch entry.

#### Scenario: Nested configuration
- **WHEN** a host applies, verifies and removes the server in a JSON configuration
- **THEN** the stdio server responds, other servers survive and malformed or included server maps are refused

### Requirement: Cursor project setup
Cursor setup SHALL use project-local MCP configuration, a tenant-bound identity and explicit revision checks.

#### Scenario: Shared configuration
- **WHEN** Cursor setup is applied, verified and removed
- **THEN** the canonical MCP server answers a read-only probe, unrelated entries survive and a Claude Code removal attempt is rejected
