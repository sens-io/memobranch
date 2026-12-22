## ADDED Requirements

### Requirement: Recall debugging
The vault SHALL explain actual recall decisions and replay a signed record under current authority without persisting query or memory text in the record.

#### Scenario: Budget and ranking
- **WHEN** approved records exceed the adaptive result count or context budget
- **THEN** report each evaluated authorized record's revision, scores and selection or omission reason

#### Scenario: Replay
- **WHEN** a reader replays a receipt after an item becomes inaccessible
- **THEN** omit the old item from the replay and show only currently eligible records

#### Scenario: Invalid receipt
- **WHEN** the actor, vault, query or signed decisions do not match
- **THEN** refuse replay before retrieval
