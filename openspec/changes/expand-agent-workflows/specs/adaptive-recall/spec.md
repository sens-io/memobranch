## ADDED Requirements

### Requirement: Review-controlled ranking
Feedback SHALL be revision-bound and require review permission. Adaptive recall SHALL rank only eligible memories, with bounded effects from usefulness, observed use, confidence and age.

#### Scenario: Concurrent feedback
- **WHEN** two reviewers record feedback against the same revision
- **THEN** only one update commits and the other requires fresh review

#### Scenario: Negative feedback on old knowledge
- **WHEN** a reviewer marks an old record harmful
- **THEN** its age is preserved and the ranking factor cannot increase

#### Scenario: Reversible decay
- **WHEN** adaptive ranking is disabled
- **THEN** ordinary retrieval order applies without deleting or modifying content
