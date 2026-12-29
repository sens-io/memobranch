# Agent workflow verification

Local development range from 7827762a (exclusive) to 22ac7429 on kevin/knowledge-expansion. Each batch went through independent read-only review. The checks below cover implementation behavior. They do not certify external services or production deployments.

| Batch | Evidence |
| --- | --- |
| Adoption | Python 3.14.6 ran the integration test against a temporary Git vault and built Node library. Client configuration and hook tests used simulated host events. |
| Learning | Regression tests cover feedback, age, approved preferences, failed runs and reminder delivery errors. |
| Collaboration | Branch tests cover isolation, explicit approval, stale revisions, conflicts and return capacity. |
| Inspection | Tests exercise recall receipts, budgets, historical graph access and stale UI responses. |
| Ecosystem | Tests cover source sync, migration and reviewed note export. Docker Compose at 00b633a5 ran as UID 1000 with a read-only root and no network. Health returned HTTP 200 before and after restart with the same vault configuration digest. Test container, image and volume were removed. |
| Evaluation | Mock HTTP tests cover provider failures, incomplete billing, budgets and refusals. A real CLI demo was started and stopped. The overview script ran with a simulated DOM and requested usage only for the fully authorized administrator across four identities. |

## Local macOS checks

- Node 26.8.2 with Git default main passed 1,104 tests, 14 release checks and 11 evaluation checks.
- Node 20.20.2 with Git default master passed 1,104 tests. Neither full suite skipped tests.
- Full runs started before the final isolation and clearance changes. Both Node versions separately passed the two affected Web and CLI tests at the final code state. Build, test type checking and the Python integration test also passed.
- Node 22.17.0 installed and exercised the local package with 549 packed entries. The pack dry run and strict validation of 34 OpenSpec items passed.
- Independent reviewers rechecked demo isolation, dashboard access and cost and refusal reporting. The original review identified a risk of replacing damaged statistics. The follow-up below records the fix.

## Pre-release follow-up

- Commits 767ac52c and a882baa3 preserve malformed statistics, including invalid UTF-8, across concurrent counter updates and successful evidence capture. Tests verified audit continuity and resumption after restoring valid statistics.
- Chrome 159 on macOS opened all 12 console views at 1440 and 390 CSS pixels with synthetic data. Candidate approval, offline Wiki queries, evidence capture, Git history and logout passed on desktop. The [overview screenshot](../../../docs/images/web-overview.jpg) shows the temporary demo before approval.
- Git 2.56 reproduced the previous CI failure while initializing a shared cache. At 2545682d, 30 shared Git and transport tests passed on Git 2.56. The whitespace and object format tests also passed on Apple Git 2.39.3.
- A local 1.1.0 tarball passed installed-package verification with the demo and usage checks. In disposable directories the four setup targets completed preview, apply, a direct MCP `memory_version` call and removal. Codex CLI recognized the enabled stdio entry. Claude Code recognized the project entry and requested approval. No real client chat, Cursor desktop or OpenClaw Gateway was exercised.
- Restarting Compose and immediately recreating the container at 3ea2fb2a interrupted the first cycle before the CLI handled termination. The next process reused PID 7 and refused the abandoned lease. The regression test now holds a writer lock, stops the waiting service and checks that only the service's own records disappear. With the fix, the original sequence and three more rapid recreations on Docker Desktop returned HTTP 200 with an unchanged configuration digest. The stopped volume had no service lease, locks or queued writers.

## Measurement limits

At 22ac7429 the deterministic synthetic evaluation passed 12 of 37 cases without retrieval, 32 with lexical retrieval and 37 with Wiki retrieval. It issued zero provider requests. These numbers describe fixture behavior only. No real model quality, token usage or billing was measured. Native client conversations, Windows and hosted CI were outside these local checks.
