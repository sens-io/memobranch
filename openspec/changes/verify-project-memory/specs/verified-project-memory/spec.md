## ADDED Requirements

### Requirement: Project evidence at use time
A bound reader SHALL distinguish current Git evidence from changed, missing or unverified references without promoting newly imported text.

#### Scenario: Opposing versions of one claim
- **WHEN** a committed guide changes on another branch and later returns to the original content
- **THEN** both ordinary and Wiki contexts withhold stale facts, explain the change and restore matching facts without rewriting evidence

#### Scenario: Independent worktrees and review
- **WHEN** a user explicitly binds a linked checkout or approves another version
- **THEN** identical documents are reusable, unrelated repositories remain distinct, and a stale approval is rejected

#### Scenario: One conclusion reviewed against two versions of a file
- **WHEN** a reviewer verifies one unchanged fact or Wiki page against a second imported version of the same bound file
- **THEN** either reviewed text can support the record, only the matching evidence counts as current, and a third text, an edited claim or a changed approval basis does not inherit permission for both

#### Scenario: Recheck a changed scope
- **WHEN** an operator changes an effective interval on a two-version fact or a paragraph would also select a competing claim
- **THEN** the earlier shared approval cannot authorize that change, expired alternatives cannot block a new review and the other branch retains its own supported knowledge

#### Scenario: Use and replace a reviewed citation
- **WHEN** a read switches between reviewed versions of a file or a new page depends on a paragraph from an older version
- **THEN** real Markdown citations resolve to the uniquely matching approved file, examples and source records remain unchanged, and new claims require the full current evidence before approval

### Requirement: Private task continuation
A handoff SHALL identify the receiving actor and project, distinguish observed from reported work, expire and convey no execution authority.

#### Scenario: Resume after a change
- **WHEN** the recipient resumes one of multiple tasks after the source, vault or selected paths change
- **THEN** the recipient sees the selected progress and drift to recheck, and another actor or project cannot resume it

### Requirement: Project memory checks
Local regression checks SHALL compare expected, forbidden and cited facts, abstentions and compatible baseline changes without writing proposed knowledge.

#### Scenario: Review a proposed answer change
- **WHEN** an authorized reviewer evaluates a pending Wiki plan
- **THEN** the comparison shows newly failing and passing checks without publishing the plan or exposing raw results in the CI summary

### Requirement: Actionable maintenance
Source changes SHALL yield grouped, permission-filtered impacts and question maintenance with explicit review.

#### Scenario: Review a change once
- **WHEN** a changed document supports multiple records or saved questions
- **THEN** a reviewer can inspect impacts, defer or dismiss that change and explicitly prepare an update without automatic approval

#### Scenario: Recompile multiple changed references
- **WHEN** several synchronized documents support one answer and the earlier summaries are valid for individual paragraphs only
- **THEN** the reviewer sees the additional current sources before compiling, immediate and queued drafts use the same source set, matching active jobs are reused and the subscription can be refreshed after separate approval

#### Scenario: Follow the source behind a cited summary
- **WHEN** a changed subscription or its replacement depends on a separate summary backed only by an old paragraph
- **THEN** identify the required current file through the visible dependencies, wait for missing texts, and allow a new answer only when the approved summaries can actually be cited

#### Scenario: Retry during cancellation
- **WHEN** a duplicate maintenance task is already stopping or its worker has exited
- **THEN** a retry must leave a runnable task, while a live equivalent task can be reused and identified in a filtered job list

### Requirement: Layered context
A caller SHALL be able to request compact, bounded context and expand references under current authority.

#### Scenario: Full record exceeds budget
- **WHEN** a complete record cannot fit
- **THEN** a permitted index entry can fit in its place without partial instructions and a revoked or changed record cannot be expanded from an old pointer

### Requirement: Transferable learning
Reusable procedures SHALL retain review and test provenance, and exported notes SHALL be reviewed and eligible at publication.

#### Scenario: Dependent code changes
- **WHEN** a validated practice depends on a changed test or implementation
- **THEN** the user can identify what to recheck before reusing it

#### Scenario: Exchange a set of linked notes
- **WHEN** approved notes are exported or edits are returned
- **THEN** preserve relative relationships, provenance and review, reject stale selections and never silently overwrite canonical text
