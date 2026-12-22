## ADDED Requirements

### Requirement: Host-selected turn hooks
Automatic memory SHALL default to off. Only host-selected project, tenant and mode can enable bounded approved-context recall or final assistant evidence capture.

#### Scenario: Prompt submission
- **WHEN** a matching project submits a prompt with recall enabled
- **THEN** provide authorized approved records as reference data without saving the prompt

#### Scenario: Finished response
- **WHEN** an opted-in host supplies a nonempty final assistant message on a successful non-recursive Stop
- **THEN** retain only the answer as project evidence, never read transcript files and never approve it

#### Scenario: Ineligible response
- **WHEN** a failed, nested, recursive, oversized or foreign project event arrives
- **THEN** no evidence is created and no recalled text is returned
