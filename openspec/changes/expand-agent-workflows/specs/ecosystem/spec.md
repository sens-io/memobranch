## ADDED Requirements

### Requirement: Incremental local evidence sync
The local host SHALL preview bounded Markdown and text directories or committed Git documents and require explicit confirmation before capturing new versions as immutable evidence.

#### Scenario: Retention
- **WHEN** a file changes, disappears and returns to previously captured content
- **THEN** report the absent source and reuse retained evidence without deleting prior versions or approving knowledge

#### Scenario: Git tree
- **WHEN** local Git mode scans a dirty repository
- **THEN** read only regular documents from the resolved HEAD commit and report its hash

#### Scenario: Watch
- **WHEN** the caller cancels polling or the selected root changes
- **THEN** stop subsequent cycles without switching to another directory
