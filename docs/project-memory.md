# Check memory against the current project

Choose a trusted checkout in the host environment. Set `AMEM_PROJECT_ROOT` to its absolute path. For a linked worktree, additionally set `AMEM_PROJECT_WORKTREE` to that checkout. The CLI, Web CLI, MCP, Harness and Codex / Claude hooks read these host settings. Library users pass `project: { root, worktree?, mode? }` to MemoryVault or the local Web server. Use a separate vault. Git imports with this binding share one origin URI for equivalent files. A second independent clone cannot be treated as that worktree. A trusted hook registered for the selected worktree accepts its children, excluding nested repositories.

The default for a configured project is `enforce`. Set `AMEM_PROJECT_MODE` to `preview` only to inspect the impact before filtering. **Preview may still supply old knowledge.** With no binding, existing unannotated records keep their old behavior. Explicit version reviews require the binding for current recall. Do not register preview on an automatic agent.

On the Version check page (版本核对), inspect the source commit, approved records and a sample question. The CLI project status action and the library's projectStatus method expose the same read-only view. A check can be current, changed, missing, unverified or historical. Only committed text in supported Git documents is compared. Unsaved and uncommitted edits are excluded. An unchanged reference does not prove the claim. Raw inspection, history and search remain available for investigation. Use recall, context or Wiki query for current answers.

## Keep two versions

1. Sync the main checkout, approve its fact with a reference to the guide and inspect it. Change the guide on another branch. The old fact now needs review.
2. Sync that version and propose a new fact with the same key and one Git source. **Before ordinary consolidation or global replacement**, open the pending candidate and choose the source-specific approval. This retains the earlier version. At the CLI the project review action takes a local JSON file via `--file`. The corresponding SDK method is `reviewProject`. The input contains `action` set to `approve`, `candidate` set to the pending ID, the full project `commit` read from status, and `confirm` set to true.
3. Switch back and verify that only the matching record is returned. A later approval against a different checkout version requires fresh review. Project review currently covers public and internal documents. One review only selects a current version of the same Git source. Existing ordinary approvals keep their global semantics.

## Review a specific reference

The `review` action takes the current record `id`, `revision`, project `commit`, `confirm` and `sources`, an array of evidence IDs in objects with an optional one-based `paragraph`. Select a whole supporting paragraph and check that later paragraphs contain no further conditions. Blank lines separate paragraphs. A selected paragraph and the preceding text have to stay unchanged and the paragraph must be unique. Omitting the number compares the complete document. Residual versions of the same source remain in provenance. Every distinct Git source must be represented. Set `historical` to true to retain an item solely for reference. Current permissions and the original evidence remain mandatory.

Source changes only affect the reading decision. Sync does not promote evidence. Plans prepared in a bound Wiki include the selected project and commit, checked again at preview and approval. The repository holding raw evidence and compiled knowledge is separate from the source repository. No Git switch or fetch is issued by these checks.
