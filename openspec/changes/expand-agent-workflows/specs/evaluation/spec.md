## ADDED Requirements

### Requirement: Comparative evaluation
Live and fixture reports SHALL separate retrieval strategies and distinguish false refusals, unsupported answers and provider errors.

#### Scenario: Missing billing data
- **WHEN** any provider request in a strategy omits usage or pricing
- **THEN** show unknown for affected totals without inventing zero cost or hiding failed requests

### Requirement: Local operation dashboard
The console SHALL show recorded operation successes, errors and denials to administrators with full vault coverage.

#### Scenario: Restricted administrator
- **WHEN** a principal lacks any scope or secret clearance
- **THEN** deny vault-wide aggregate access and omit the dashboard from the overview

#### Scenario: Damaged statistics
- **WHEN** existing counters or gauges cannot be read or have an unsupported format
- **THEN** preserve the file, show usage as unavailable and allow memory operations to finish without resetting counters

### Requirement: Isolated interactive demo
The CLI SHALL offer a temporary interactive console with synthetic data and a local model substitute.

#### Scenario: Isolation and cleanup
- **WHEN** a demo runs beside a production vault
- **THEN** keep all mutations in a fresh temporary vault, never use configured providers or shared sources, and remove demo data after normal shutdown
