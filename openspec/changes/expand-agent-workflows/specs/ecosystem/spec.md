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

### Requirement: Local Compose maintenance
The container SHALL run maintenance without published ports, load a mounted key and persist the vault across restarts.

#### Scenario: Fresh and existing volumes
- **WHEN** the service starts twice on the same empty volume with a valid key
- **THEN** initialize once and report healthy without replacing the configuration

#### Scenario: Stop during the first maintenance cycle
- **WHEN** the container receives a termination signal after acquiring its lease but before reporting readiness
- **THEN** cancel its own pending work, wait for protected writes and release its lease and queue entries before exiting
- **AND** allow another process to start on the same volume without disturbing other live writers

#### Scenario: Unrelated files
- **WHEN** a nonempty directory lacks vault configuration
- **THEN** refuse automatic initialization

### Requirement: Reviewed Obsidian exchange
The host SHALL preview a bounded local Markdown copy of an authorized Wiki page and require review of the exact edits before preparing a correction.

#### Scenario: Edited note
- **WHEN** the author confirms the reviewed note against its unchanged Wiki revision
- **THEN** capture the correction as evidence and return a proposal requiring separate Wiki approval

#### Scenario: Conflicts
- **WHEN** the note, destination, selection or Wiki revision differs from the preview
- **THEN** reject confirmation without replacing a file or approving knowledge

### Requirement: Agent memory migration
The host SHALL migrate Markdown or validated conversation records as evidence after explicit review.

#### Scenario: Repeated migration
- **WHEN** an identical agent file is confirmed again
- **THEN** reuse its evidence without creating candidates or approving knowledge
