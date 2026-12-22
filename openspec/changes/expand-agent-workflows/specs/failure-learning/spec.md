## ADDED Requirements

### Requirement: Derive a reviewable lesson from a corrected run
The vault SHALL derive a signed proposal from ordered failure and successful retry evidence for one task, a supplied correction and optional independent successful examples. Source permissions and existing validation requirements SHALL apply.

#### Scenario: One corrected attempt
- **WHEN** a user supplies two distinct runs for the same task and a correction
- **THEN** the proposed steps, failure, correction, outcome, constraints and source hashes are reviewable without knowledge promotion and cannot alone qualify for skill export

#### Scenario: Mismatched evidence
- **WHEN** runs belong to different tasks or families, outcomes are reversed, or classification is lowered
- **THEN** refuse before returning any lesson
