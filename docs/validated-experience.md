# Experience checks and explicit skill export

Available through the library, CLI, explicit MCP/Harness tools and local Web console.
Not a claim about real-world agent effectiveness. Core management does not call a
model or external service; any trusted evaluator's effects are the host's responsibility.

## Learning from a corrected attempt

The library method `experienceLearn` and CLI action `experience learn` accept a lesson input (use a private JSON file via `--file` for the CLI). Supply `name`, `description`, `correction`, `sensitivity` and `traceIds`. Order the IDs as failure, successful retry for the same task with a different run ID, then optional successful examples from distinct tasks in the same family. This order is the caller's account of events. The comparison uses exact action text. It preserves the retry sequence and describes added and omitted steps without claiming causality.

Choose a classification covering the correction and all sources. The draft inherits the sources' scope. Only use corrections permitted in that scope. Use explicit confidential selection where required. The generated conditions include both contexts and the limitations combine all traces. Repeated actions are compared by count. Signed plans allow up to 2000 characters per context, 20 distinct limitations and 100000 procedure characters including both sequences. Longer traces remain valid evidence but cannot always fit a lesson. Overlong drafts are refused whole. Review all quoted content as untrusted observations before validation. One successful retry alone cannot qualify a skill. No memory or skill is installed automatically.

## Recording traces

An execution trace records `family`, `taskId`, `runId`, `context`, `actions`,
`observedResult`, `outcome` (`success`, `failure` or `partial`) and `limitations`.
These are the caller's observations, **not independently verified facts**. Capture
stores ordinary immutable evidence with the normal scope, encryption and audit
rules. A changed observation is new evidence, not an edit to its old record.

```sh
amem experience capture --root ./vault --file trace.json --scope project
amem experience prepare --root ./vault --file proposal.json
amem experience export ev-0123456789ab --root ./vault --confirm
```

`proposal.json` contains `traceIds`, a lowercase hyphenated skill `name`, a
descriptive `description` explaining when to use it, `procedure`, `conditions`
and `limitations`. Capture needs write/read permissions in the CLI. Prepare needs
read/write. Library validation needs read/write/review. Export needs read/review
and `confirm: true`. Confidential materials additionally require the matching
`includeSensitive` / `includeSecret` option at prepare, validate and export (or
`--include-sensitive` / `--include-secret` CLI flags).

Prepare returns a signed local proposal valid for 24 hours, not an approved
memory. One anecdote may produce a proposal, but cannot qualify for export.
Incompatible nonpublic scopes cannot be combined. Sensitivity cannot be reduced;
the proposal can optionally raise it using `sensitivity`.

## Validation must be supplied by a trusted host

`vault.experienceValidate(plan, suite, runner, options)` takes **application code**
as `runner`. Neither CLI nor agent input may choose an executable/module or submit
prefilled passing results. The host must select meaningful tests and evaluate the
actual behavior of the exact procedure. It must also classify any newly produced
private outputs correctly; there is no automatic secret detector or OS sandbox.

The suite contains `name` and `cases`; each case has `id`, a distinct held-out
`taskId`, `category` (`transfer`, `retention`, `safety`), `input` and a nonempty
list of named `criteria`. Requirements:

- At least two distinct successful source tasks, or the configured
  `minimumProcedureEvidence` if larger; duplicate runs of one task do not count.
- At least two transfer tasks, one retained-behavior case and one safety case.
  All case tasks are distinct from each other and from the source tasks.
- For each case, the callback returns `observed` and `checks`, with exactly one
  `{ criterion, passed }` result for every declared criterion.
- All cases and criteria must pass. Errors or malformed results are stored as
  generic failed cases without callback exception text. Cancellation or deadline
  before commit preparation aborts without a new report. If cancellation arrives
  after a transaction is ready to commit, the existing atomic commit rule applies:
  it settles and the cancellation error identifies the completed commit.

The callback receives `{ plan, test, signal }`. Its plan/test values are isolated
copies. A callback must actually exercise the described procedure and compare its
observations with independent expected behavior; returning constant `true` is not
meaningful validation. The library checks binding, structure and coverage, **not
semantic correctness or evaluator honesty**. The runner is trusted local code and
is not sandboxed. It should honor the signal and stop external work itself.

Validation is sequential and bounded: 4–32 cases, 1–16 criteria per case, default
30-second total deadline (configurable 100–120,000 ms), bounded complete artifacts.
Pass `signal` or use `withOperation` through an existing invocation. Late work
cannot use the cancelled operation to start new vault writes; arbitrary external
effects remain the trusted host's responsibility.

Reports are immutable evidence binding the exact signed proposal, input suite,
observed results and classification. Source hashes, current config, tenant,
permissions, private selection and keys are checked again before persistence and
at export. Changed config requires preparing and validating again. No formal
memory is promoted, even after passing tests. Existing manual procedure approvals
alone do not qualify for this export path.

Final permission checks include the current principal's tenant after asynchronous
reads and lock cleanup. If expiry or an authority change is detected after an
already-ready commit completes, the error preserves its normal code and
adds `completedValidation` with the saved evidence ID and commit. It does not
return report plaintext. Inspect that record with current authority; do not assume
the error means nothing was saved or blindly repeat the evaluator.

## Export is data, not installation

`vault.experienceExport(validationId, { confirm: true })` returns JSON with
`files['SKILL.md']` and `files['references/validation.md']`. The CLI prints that
same JSON; it does not create folders. The caller decides where to save and review
the files. No automatic installation, execution, permission grant or publication.
The skill states its applicability, limits, current-authorization requirement and
selected validation provenance.

An exported plaintext skill may contain private material and cannot be recalled.
Removing access or a source encryption key stops **new** exports, not copied
files. A passing synthetic suite proves only those checks; separately measure
real transfer quality before relying on it in production.

## MCP and DeepSeek Harness

| Tool | Input | Current permission |
| --- | --- | --- |
| `memory_experience_capture` | `{trace, scope?, sensitivity?}` | write |
| `memory_experience_prepare` | `{proposal}` with the preparation fields above | read + write |
| `memory_experience_inspect` | `{validationId, includeSensitive?, includeSecret?}` | read |
| `memory_experience_export` | `{validationId, confirm:true, includeSensitive?, includeSecret?}` | read + review |

Capture records observations only. Prepare returns a signed proposal without
running validation or approving a memory. A trusted host validates through the
library separately. Export returns file strings, never saves them to an agent's
filesystem or installs/executes them.

No validation, evaluator-selection or installation tool is registered. Inputs
cannot override the server's root, tenant, principal or permissions, choose a
runner/module, supply prefilled validation results, or pass a JSON cancellation
signal. Unknown fields are rejected at both the outer and structured-input levels.
The existing host invocation and shutdown signals own cancellation.

Harness registers only tools for which the combined grants are present; capture
defaults use its existing server `defaultScope` / `defaultSensitivity`. MCP keeps
the existing convention of visible tools with runtime permission checks: listing
a tool is not a grant. Both adapters return complete results within a 9 MiB
escaped-JSON allowance, failing rather than truncating skill instructions.
Private selection, current source/key access, tenant and expiry checks still
apply. Returning skill strings does not authorize sharing private material or
performing the actions described by the skill.

## Local Web workflow

Open **经验与技能** in the local console. Capture is separately confirmed; enter
source trace IDs and applicability/limitations to prepare the exact proposal.
The list searches raw markers, not verified passing status. Sensitive and secret
records are excluded before decryption until explicitly selected. Broken keys
in opted-in records produce an error rather than silent partial results.

The ordinary `amem web` server intentionally has no evaluator. Application hosts
can call `startWebServer(root, { experienceRunner })` with their own trusted
`ExperienceRunner` function. This is optional code, not a vault setting, script
upload or CLI module path. It must actually exercise the proposed procedure and
evaluate meaningful independent expectations; no universal evaluator is bundled.
The host remains responsible for that callback's external effects and access.

The page provides structured 4–32 checks with task IDs, input, category and named
criteria. Running them requires read/write/review plus separate confirmation;
it uses the core's deadline, cancellation, source checks and immutable reports.
Failed checks are shown, not promoted. A stored validation ID can also be supplied
after validating separately through the library.

Export requires another confirmation and current source/key checks. The page
shows complete plaintext and separate **下载 SKILL.md** / **下载 references/validation.md**
buttons; it never downloads automatically, installs or executes. Browsers save the
second file as `validation.md`: place it in `references/` yourself. No offline copy
can be recalled. Editing the proposal/private selection removes old validation
and download controls. Leaving/logout cancels owned requests and clears drafts;
drafts are not browser-persisted. Stopping a save does not undo a completed commit.
Uncertain saves are not automatically retried; inspect records and Git history.

HTTP has strict bounded inputs. The validation request alone may use the existing
16 MiB review allowance; capture/prepare/list/export requests remain at 1 MiB.
The normal local token, Host/Origin, operation and resource grants apply. No new
vault schema, cloud account, database, permission grant or required configuration.

## Attach a code review

In a [bound project](project-memory.md), prepare or learn a proposal with an optional `review`. Supply `reviewId`, `rationale`, a full integrated `commit` (use the resulting commit for a squash), and separate `implementation` and `tests` arrays of 1–24 unique relative paths each. Order `traceIds` by failed test, passing retry of that task in another run, then success on at least one other task. Include the actual test observations in each trace's `observedResult`.

Git verifies commit ancestry and compares selected committed files and modes. Uncommitted changes are outside this comparison. The operator reports the rationale and test results. No hosted review service is queried and no commands are taken from traces. Review material and observations are included in validation evidence and plaintext export. Choose sensitivity accordingly.

After a successful host run, validate the **same signed proposal** again with its first evidence ID as `previousValidationId`. Both runs must meet the held-out requirements. Web fills the first ID after a pass and requires a separate confirmation for the repeat. Proposals without a review still use the original single validation.

Check `experienceInspect`, the inspect action under CLI experience, the read-only tool above or the Web validation panel. `passed` refers to the selected run. `ready` includes expiry, the required repeat and file checks. Export still requires current review permission and confirmation. If code or tests change, review the new revision, collect current observations, prepare again and repeat validation. Existing skill copies remain outside the vault.
