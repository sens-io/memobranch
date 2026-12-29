## ADDED Requirements

### Requirement: Read-only profile and cleanup suggestions
The vault SHALL show only current approved user preferences in the profile and derive review suggestions without promoting or deleting memories.

#### Scenario: Restricted profile
- **WHEN** a reader requests their vault's profile
- **THEN** pending, revoked, conflicted, expired, project-scoped and inaccessible records are excluded before pagination

#### Scenario: Cleanup
- **WHEN** visible memories contain negative feedback, conflicts, stale validation, expired intervals or repeated statements
- **THEN** suggest review by ID and revision without editing any record

#### Scenario: Periodic reminders
- **WHEN** the service explicitly enables suggestions
- **THEN** each maintenance cycle reports only authorized first-page counts and a continuation indicator before expiry processing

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
