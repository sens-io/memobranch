## ADDED Requirements

### Requirement: Local Python memory access
Python callers SHALL use a tenant-bound principal, read only by default, with no automatic approval.

#### Scenario: Explicit turn capture
- **WHEN** a write-enabled host opts into completed-turn capture and the callback succeeds
- **THEN** the conversation is retained as evidence only and an identical retry reuses it

#### Scenario: Callback failure
- **WHEN** the callback raises an exception
- **THEN** no conversation is captured

#### Scenario: Restricted reader
- **WHEN** a reader requests a write or supplies a different tenant
- **THEN** the unauthorized operation fails without creating evidence
