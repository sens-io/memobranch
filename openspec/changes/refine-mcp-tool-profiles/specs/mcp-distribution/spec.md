## ADDED Requirements
### Requirement: Host-selected MCP tool sets
The server SHALL apply host-selected profiles before dispatch and preserve existing permission checks.

#### Scenario: Inspection
- **WHEN** inspect is selected with a write-capable actor
- **THEN** only recall, expansion and history are listed and direct capture cannot change the vault

#### Scenario: npm default
- **WHEN** the mcp subcommand starts without a profile
- **THEN** it adds capture to the inspection tools and refuses capture without write access

#### Scenario: Standalone compatibility
- **WHEN** a standalone client omits the profile
- **THEN** the complete legacy set remains available under existing host configuration and authorization
