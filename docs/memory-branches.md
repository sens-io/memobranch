# Memory branches and pull requests

A branch holds one signed multi-page Wiki proposal in a local encrypted workspace. Different agents can compare independent proposals against the same approved knowledge. Only the final Wiki transaction changes canonical pages and Git history. The branch does not fork raw evidence or the Git repository. A trusted host must supply distinct principal IDs and permissions. Anyone controlling the host or master key is outside this isolation boundary.

Use the library method vault.memoryBranch(action) or the branch CLI with --file pointing to a local JSON action (up to 1,000,000 bytes). Keep these input files private. The vault needs AMEM_MASTER_KEY. Get a signed plan from a non-applying Wiki ingest, filing, repair or manual merge operation. Use its plan object unchanged.

| Action | Additional fields | Result |
| --- | --- | --- |
| create | name, reviewer, plan | Private draft, ID, revision 1 and page preview |
| status | id | Author retrieves the current revision even after a snapshot conflict |
| show | id | Current changes, evidence references, approvals and comments |
| submit | id, revision | Author opens the request to the designated reviewer |
| comment | id, revision, page, text | Either participant comments on a changed page |
| approve | id, revision, page | Reviewer accepts one page |
| return | id, revision, page, text | Reviewer requests changes and clears approvals |
| replace | id, revision, plan | Author starts a new draft at the next revision, clearing prior approvals and comments |
| merge | id, revision | Reviewer explicitly applies all approved pages |
| discard | id, revision | Author deletes local branch state |

Use the page key and latest returned revision. An author needs read and write permissions. The reviewer needs read and review permissions. Share the branch ID directly with the reviewer. Drafts are invisible to the reviewer until submitted. Never include unrelated sensitive information in comments or branch names.

A stale snapshot blocks preview and merge. Prepare a fresh plan and replace the proposal or discard it. On uncertain completion check Git history before retrying. Successful merge returns the commit and a cleaned flag indicating whether the reviewed local copy was removed. If cleanup fails, check for a newer revision before discarding anything. Branches are limited to 100 per vault, 199 comments plus a return reason per proposal and 4.95 MB for new proposals and comments. The store accepts up to 5.05 MB for review decisions on older 5 MB proposals. Evidence erasure clears all local branches. Store any discussion that must survive replacement or erasure separately under appropriate retention controls.
