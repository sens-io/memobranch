## ADDED Requirements

### Requirement: Registry stdio distribution
The primary npm executable SHALL serve MCP over stdio with the configured vault and tenant when invoked with the registry arguments.

#### Scenario: Registry client
- **WHEN** a client launches the manifest against an initialized vault with default permissions
- **THEN** recall succeeds and capture is denied

### Requirement: Glama inspection
The inspection image SHALL provide a disposable read-only MCP server without host secrets.

#### Scenario: Offline inspection
- **WHEN** a new container starts without network or mounts
- **THEN** it lists tools and permits recall without granting writes
