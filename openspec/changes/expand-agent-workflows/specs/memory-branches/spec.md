## ADDED Requirements

### Requirement: Isolated proposals
A branch SHALL keep an author's proposed Wiki pages separate from approved recall. Every view SHALL recheck the current tenant, actor, source permissions and plan snapshot.

#### Scenario: Parallel agents
- **WHEN** two agents create drafts against the same base
- **THEN** each can inspect its own proposed pages without changing the other's draft or approved recall

#### Scenario: Restricted reviewer
- **WHEN** a designated reviewer loses access to supporting evidence
- **THEN** inspection and merge fail without disclosing branch content or comments

### Requirement: Explicit memory pull requests
A branch SHALL allow submission to another reviewer, page comments, return for revision and separate explicit merge of a fully approved revision.

#### Scenario: Revision after return
- **WHEN** the author replaces a returned proposal
- **THEN** previous approvals no longer count and stale review actions cannot change the new proposal

#### Scenario: Conflicting merge
- **WHEN** an approved proposal's snapshot is no longer current
- **THEN** merge refuses the stale proposal and preserves the intervening canonical changes

#### Scenario: Complete review
- **WHEN** the designated reviewer approves each changed page
- **THEN** canonical state remains unchanged until an explicit merge applies the reviewed plan through the existing Wiki transaction
