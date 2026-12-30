# Verification of the six project-memory workflows

Tested on 2026-12-30. Repository `sens-io/memobranch`, branch `kevin/verified-agent-memory`. Source and README candidate `815e2405a13b0b7d724cb6818a3b8da8f63e484e` includes upstream `23adab09540ab4f53002d1458b61bac2b4f51bf7`. The record below covers local acceptance. No hosted CI run or package publication is implied.

## What was exercised

The test paths refer to the source checkout. The published package excludes the test directory.

| Increment | Observed behavior | Regression tests |
| --- | --- | --- |
| 1. [Git references](../../../docs/project-memory.md) | Change or remove the guide, switch back, compare approved alternatives, and repeat from a linked worktree. Current reads recheck evidence and permissions. Reusing a logical page name preserves the other version and valid links. Readers can distinguish approved paragraphs from a whole file. | `test/git-project.test.ts`, `test/project-versions.test.ts` |
| 2. [Private handoff](../../../docs/handoff.md) | Select work by recipient and task. Resume after a checkout or evidence change, distinguish reported work from observations, reject the wrong identity, and withdraw an active task. Expiry and loss of access suppress unavailable information. | `test/handoff.test.ts` |
| 3. [Project checks](../../../docs/project-checks.md) | Check required text and citations on the same record, forbidden mentions, withheld records, empty results and budget omissions. Compare compatible snapshots and a signed proposal before applying it. Distinguish a claim from a generated citation path or a quoted question. | `test/project-check.test.ts` |
| 4. [Maintenance](../../../docs/project-inbox.md) | Group affected pages and subscriptions, compare source versions, defer or dismiss a change, and prepare a reviewed replacement. Explicitly enqueue, cancel and retry. A new answer must cite usable support. Missing texts, stale handles, indirect dependencies and concurrent approval all have regression cases. | `test/project-impact.test.ts`, `test/wiki-jobs.test.ts`, `test/review-ui.test.ts` |
| 5. [Context](../../../docs/context-layers.md) | Read full records, bounded overviews or references. Recheck actor, scope, opt-in, expiry, revision, checkout and revocation at expansion. Exercise setup diagnostics and an offline client round trip. | `test/context-layers.test.ts`, `test/integration-harness-memory.test.ts` |
| 6. [Experience](../../../docs/validated-experience.md#attach-a-code-review) and [linked notes](../../../docs/wiki-bundle.md) | Check a review against a committed implementation and its tests. Link two validations before explicit export and detect later drift. Preview a selection, export relative Markdown links, capture a return as evidence and approve separately. Check stale selection, cancellation, dependent pages, interrupted writes and retry. | `test/experience-review.test.ts`, `test/experience-adapters.test.ts`, `test/wiki-bundle.test.ts` |

## Independent checks and corrections

The development cycle used separate reviewer agents reading fixed Git commits. The reviewers inspected source and tests. The main development session reproduced findings and ran the tests. No human reviewer was involved.

- Version review and recall were checked together across repository identity, checkout changes, duplicate keys, narrowed approvals, revocation, dependent citations and Markdown links. The changes include a regression for text such as `Atlas [dev]:` before a real link.
- Handoff and experience review covered stale verification reports, simultaneous changes and the distinction between one successful run and a linked repeat. Project checks covered forbidden content, malformed structure, case budgets and identifying the right citation.
- Exchange review covered stale or oversized returns, cycles, interrupted exports and the final Git outcome. A separate shared Git regression covers transient loose-object hard links during fetch. Stable checks before and after transfer still apply.
- The queue regression reproduced a retry returning a worker that was already stopping. The revised test waits for cancellation to be observed and retries as an independent caller. It passed three consecutive local runs. A stopped process is covered using a reaped child process and recorded job state. Another integration test terminates an actual worker.
- Review found an old paragraph being used as the full basis for a fresh answer, including a circular pair of historical redirects. The inbox and compiler now use the same evidence test. A second reproduction compiled the files separately and found an indirect dependency. Both immediate and queued proposals now disclose the same required texts. Another case re-reviewed the cited page itself, checked that refresh was unavailable, then approved the new support before refreshing.
- The final review of `6a06eb24` covered both indirect dependency cases. Review of `815e2405` checked the README instructions, actor permissions and missing-input behavior. No reproducible open issue was reported in those reviews.

## End-to-end checks

**Browser.** A headed Chrome session used a temporary profile and an isolated loopback Web server. The tests covered desktop and mobile layouts at 1400 × 960 and 390 × 844 CSS pixels. They exercised the Git status panel, context expansion, checks, handoff, maintenance and subscription views, ZIP download and edit return, independent approval, repeat validation and changed test files. Another run checked that a missing related file keeps comparison available but prevents submission, that sync restores the actions, and that a retry from the cancelled filter identifies the live job. No horizontal overflow was observed at the measured mobile states. The Wiki model and the trusted experience runner used synthetic responses.

**Public types.** A separate TypeScript 6.0.3 consumer imported the installed library, including the six workflows' public types, and type-checked them in strict NodeNext mode with declaration checking enabled. It used the project's Node declarations and compiler. No type errors occurred.

**Installed clients.** A clean consumer installed the local tarball. Two real MCP clients used the main executable's MCP subcommand and the standalone executable over stdio, with distinct read/write and read-only identities. An approved guide used port 4100. After a new Git commit changed it to 4200, the recipient saw handoff drift. Neither value was supplied as current before review. The earlier expansion reference was rejected. A new approval returned 4200 with the expected source, switching back returned 4100, and withdrawal prevented resumption. The read operations left the vault commit unchanged. The offline demo also excluded pending records.

**Installed CLI.** Two linked pages were exported to a directory with spaces and Chinese characters. An edit returned through the review flow. The current check failed on the missing claim. The proposed check reported one fix, with no raw claim, path, record ID or proof in the CI response. After explicit approval the same check passed against the baseline and the original guide was unchanged. Only initial compilation used a synthetic model.

**Synthetic evaluation.** Dataset `memobranch-synthetic-memory-v1`, digest `a6b488b8a47636041b855ed5985aaa6ed60c4c6a3911d11221db7744f31b724e`. Run `run-2026-12-30T10-14-39.569Z-59754385` used Node 22.17.0 on macOS and the deterministic protocol double. The evaluator flagged the working tree because an existing, untracked research note was present. Tracked files matched the candidate. Clean package archives excluded the note.

| Retrieval strategy | Cases passed | Expected refusals passed | Provider requests | Errors | Budget skips |
| --- | ---: | ---: | ---: | ---: | ---: |
| No retrieval | 12 / 37 | 12 / 17 | 0 | 0 | 0 |
| Lexical retrieval | 32 / 37 | 12 / 17 | 0 | 0 | 0 |
| Wiki | 37 / 37 | 17 / 17 | 0 | 0 | 0 |

These are three strategies on the same candidate. The synthetic cases do not measure language understanding, live-model quality or developer productivity. No human assessment of the 111 generated results was performed.


## Runtime and package results

We ran `npm run check` at the repository root. It built the package, type-checked the tests and ran three suites. Full-check rows report passed tests for the main suite, the release script and the evaluation runner. A dash marks an install-only check. The Git column is the process-local `init.defaultBranch` used by test repositories. No developer Git defaults were changed.

| Host | Node.js | npm | Git | Main suite passed | Skipped | Release | Evaluation | Installed package |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| macOS | 22.17.0 | 10.8.2 | main | 1259 | 0 | 14 | 11 | Passed |
| macOS | 22.17.0 | 10.8.2 | master | 1259 | 0 | 14 | 11 | Passed |
| macOS | 20.20.2 | 10.8.2 | master | 1259 | 0 | 14 | 11 | Passed |
| Debian | 22.24.0 | 10.9.9 | main | 1250 | 9 | 14 | 11 | Passed |
| Debian | 20.20.2 | 10.9.9 | master | 1250 | 9 | 14 | 11 | Passed |
| macOS | 20.0.0 | 9.6.4 | master | — | — | — | — | Passed |
| Debian | 20.0.0 | 9.6.4 | master | — | — | — | — | Passed |

Every completed suite had zero failures and zero cancellations. The nine Linux skips cover two Darwin process cleanup cases and seven macOS Git executable lookup cases. They ran on macOS. The suites checked cancellation and timeouts in `test/git-cancellation.test.ts` and cancellation during shared Git reads in `test/git-shared-wiki-adapters.test.ts`.

- macOS 15.5 on Apple silicon used Git 2.39.3 (Apple Git-146). The full checks ran from the local checkout. A separate clean Git archive with `npm ci`, `npm pack --dry-run` and a local pack supplied the macOS install tests. All four used that same tarball.
- Debian 12 on ARM64 used Git 2.39.5. The Linux checks ran as the node user in `/tmp/memobranch` inside a disposable container without host mounts. The source came from the same Git commit. Both full checks included a clean dependency install, a dry pack and verification from a fresh local pack.
- Installed package verification used `npm run test:package` with the supplied tarball on macOS and a fresh local pack on Linux. Node 20.0.0 ran the distributed JavaScript. The development test loader requires a later Node version. The Linux minimum-runtime check reused the built candidate.
- The tested macOS tarball had 608 files, including 276 files under `dist/`. All 276 matched the Linux build byte for byte. The macOS tarball's SHA-1 was `470c946ec4e208d9551816d295301801dcc800bf`. This identifies the test artifact before adding this verification record and marking the final task complete.
- `npm audit --omit=dev` and `npm audit` each returned zero reported vulnerabilities. OpenSpec 1.0.2 strict validation passed all 36 items. Local link checks included targets and Markdown section references. Both README files used the registered MCP and DeepSeek Harness tool names.

## Boundaries

- These checks are local. The Linux host was an ARM64 Debian container. No GitHub-hosted runners, Windows acceptance, live paid model assessment, external account changes or publication were part of this cycle.
- Project checks cover committed source documents in an explicitly bound project. Uncommitted edits and model use of supplied context cannot be inferred from recall. Hosted Codex and Claude Code sessions were not run. Hook tests supplied synthetic host events. The DeepSeek Harness adapter was exercised through its SDK.
- The reviewed return flow accepts the exporting vault's own selected bundle. It does not accept arbitrary external archives or retract copies a reader already saved. Experience validation used a host-supplied runner. It never ran instructions from a stored task.
- The package version inherited from the upstream branch is 1.1.1. These results apply only to the local candidate. Existing installations do not gain these changes until a new version is published. No database migration or mandatory configuration change was added. The release command expects a clean working tree, including untracked files.
- Project binding uses `AMEM_PROJECT_ROOT` and optionally `AMEM_PROJECT_WORKTREE` and `AMEM_PROJECT_MODE`. Private handoffs, subscriptions, saved decisions and queued work require the existing `AMEM_MASTER_KEY`. Context detail (`AMEM_CONTEXT_DETAIL`) and hook diagnostics (`AMEM_HOOK_DIAGNOSTICS`) are optional. No credentials belong in a project file.
- Follow the [core design](../../../docs/design/llm-wiki-core.md) for the remaining limits of the Wiki pattern. Old documents and original evidence are not silently rewritten.

## Commit ledger

The following 49 commits are the branch difference from `23adab09540ab4f53002d1458b61bac2b4f51bf7` through the tested candidate, in development order. The final documentation-only verification commit records this ledger.

- `a44db4e98fd6b875a6e13b867ed11f1b6d68bdb6` feat(project): verify Git references and review version-specific memories across clients
- `f1a8c2e7bd103b329b82daeaf28c2a86764c5d43` fix(project): enforce provenance through Wiki review, context and static projections
- `75ce48100089fec41f6e8ef4cf991a6410a384a8` fix(project): isolate same-name Wiki revisions and revalidate dependent answers
- `9d2d9fde57d8ade87e0b84d1556f993a774130a6` fix(project): share version eligibility and keep repository approvals independent
- `9b2c1c38b8c4f59941251fdc041f0cc8ba383a77` fix(project): restore conflicts per repository and respect legacy approvals
- `3ed506d99e454c922902730f0758034588591b44` feat(handoff): resume selected encrypted project tasks across agent clients
- `1224a8e5ad93d1562a77287676085d9b6d3d4b08` fix(handoff): recheck snapshot drift and keep stale reports separate from task state
- `9f1fbd1d5101b6457110729d5097c41cb3971598` fix(web): distinguish expired validation results from absent reports
- `ee83cc55095bf4a4369afd8dfc4777279e6ff4b3` feat(checks): compare approved recall and signed Wiki proposals in isolation
- `20ec90d6c3a04a8cfcaa42a61b234fdff797355a` fix(checks): test current claims and compatible baselines across review adapters
- `3cf8bbd8218c0d522fe80d84a8835502d05fc492` fix(checks): ignore quoted analysis in questions and align CLI input limits
- `25daa34d59bababa439183ed1e85c9dabd7c092b` feat(maintenance): group source impacts and review saved questions with current evidence
- `66e8e06b39664889b8106407a8f2c8021d4c6ea3` fix(maintenance): keep reviewed answers stable and release the vault while drafting
- `29fb2768af74e4ce60fd71e57c28bde4c0665111` fix(inbox): resolve independent answer revisions and recover prior subscriptions
- `9eb3e632b385ceec63ef94284991518ac37cd277` fix(inbox): match historical source replacements to direct evidence
- `e5fb7afe6eab5202ac2991d26a07f45e725bb58f` feat(context): support budgeted references, checked expansion and offline client probes
- `980b70b1c562a92412046cd946fc17fe7f63c787` fix(context): align expansion, reserve warning space and preserve lifecycle details
- `585f8e90225c23948491bc5029ca76eaa8fcd48a` feat(experience): verify reviewed Git dependencies and require linked repeat validation
- `d9729589dcb8b4c011420b38c4475b15d72a856e` fix(experience): preserve repeat state, show review progress and recheck missing commits
- `ce465c33308be72fe4aeb3657fa58d7c28f53205` feat(wiki): review selective Markdown exports and return linked edits as signed proposals
- `db7b201e166f0fe0ef5ed06069fbf8c911ddb24c` fix(wiki): scope exchange approvals and withhold dependents missing returned evidence
- `2e44dd219706ffe4f6bdcd7bd8c7db1e2b87f1f8` fix(wiki): review dependent cycles, inherit revised scope and enforce expiry on correction
- `c2869ba5c80b58d2d05a2216641ed9c7f11bb100` fix(wiki): preflight linked edits, preserve Markdown and clean up interrupted exports
- `084425ec3a45bbf57ba3b9585a3ea5282bc1ee32` fix(wiki): check full review limits and retain receipts through cancellation
- `752362f97f18005300426570a568e3309a514998` fix(wiki): keep reference labels and report confirmed Git writes before cleanup
- `474eefd554e398e637756208860d51a7d99f27b0` fix(git): keep uncertain baselines out of bundle receipts and handle escaped fragments
- `653964c97e0ada9766ec66b73cb9d945531d611b` feat(project): review one conclusion against two exact file versions and cite the active one
- `c992b0a9b4ca642069a455378bc3ee991613d755` fix(checks): distinguish forbidden claims from generated IDs and timestamps
- `cca9cb92950f1ebcfb1e561d94a3cb1cafc63668` fix(project): recheck versions across scope changes, repairs and subscribed answers
- `88e4a7beaa3b1d865e12e0e814123356d010f5cf` fix(checks): preserve returned answer edits and skip generated import metadata
- `c8a81e3f355478d9532c453011e3988b72c4808c` fix(project): compare reviewed paragraph prefixes and retire ended versions
- `c07f4fafe426324d175bcae600767b68ce309be3` fix(project): allow a replacement for expired merged file evidence
- `fdbdb78c8a88e955a3d35c439a3093fd92ad93a0` fix(checks): separate authored answers and generated Markdown blocks
- `1dba319fb939c9acf518e0ceb4233171e9f080ed` fix(wiki): reuse eligible summaries and require current citations for refresh and repair
- `8a746199e9ecc6c48c1627612f4bf41b87c7b658` fix(checks): support reformatted questions, imported notes and mixed line endings
- `76a86aea71cdcc714cd7813f912044f146a6e66e` fix(checks): identify imports by immutable evidence and skip each question
- `f564601292a0b912c315bf492f41452065f2b409` fix(wiki): restore explicitly recompiled evidence and validate links against current sources
- `b417eca89dcaa183d8a09a23be9b5fd5387e6b5b` Merge origin/main at 23adab09 for MCP Registry integration
- `ce68635862360bedd1b6312942e192d36ad00d6d` fix(sharing): count transient loose-object links during Git fetch
- `937e9ad375ddc48fa2f96cc1109968d21f4c3089` fix(wiki): resolve current Markdown references and verify inherited paragraph evidence
- `fcc90742d8550de8a1158ea68201b30a61cba765` fix(wiki): preserve versioned links in dependent plans and exclude generated paths from checks
- `9ad6fce594583e09a1e7d29a6d30f2403c9be875` fix(inbox): review related current sources together and isolate unrelated partial approvals
- `e006a70f32f795d05264bbb3145f9f5e73a16e15` fix(wiki): locate embedded Markdown destinations without consuming adjacent links
- `22356d8590db78901b208fa3b11a7c18e7c5d69f` fix(inbox): recheck current support and reuse active jobs on retry
- `fdd6380d69a14d9a886c8ec4508ec423f7d7cda8` fix(jobs): retry stopped work and identify reused maintenance jobs
- `ffb7f0c4ef2b46e1f93a959a52315750154828a4` test(jobs): retry from a separate client after worker cancellation is observed
- `1f38ec4d654576525587fb6b02ee7afb34741a04` fix(inbox): check full supporting texts consistently before compiling or refreshing
- `6a06eb2490ed86c42518c077943cd9b64928a74f` fix(inbox): follow indirect paragraph dependencies before proposing fresh answers
- `815e2405a13b0b7d724cb6818a3b8da8f63e484e` docs: show compact reads and project handoffs for MCP and DeepSeek Harness
