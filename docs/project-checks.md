# Project memory regression checks

Use a [bound project](project-memory.md) in enforce mode and run the same small set of questions whenever a source or a Wiki proposal changes. Keep the JSON suite in the project. Prefer synthetic samples in shared repositories. Example for the local operator:

```json
{
  "name": "Atlas local service",
  "actor": "human",
  "cases": [
    {"id":"port","query":"Atlas","required":[{"text":"4100","citations":["ev-0123456789ab"]}],"forbidden":["4200"]},
    {"id":"unknown","query":"UnrecordedTopic","expect":"empty"}
  ]
}
```

Replace the sample evidence ID with an actual authorized source. The expected actor must match the active host identity. Run separate suites as other identities, with their own configured scopes, to test restricted access. An optional full project `commit` requires that exact Git version. Without it, keep the same suite across changes to compare outcomes. Up to 50 cases run locally with ordinary and Wiki lexical recall, excluding confidential documents. Each can set `limit` and `maxCharacters`.

- `answer` requires one or more text matches. The same packed record must include every required citation for a claim. Matching ignores case and repeated whitespace and applies Unicode NFKC normalization. Generated evidence lists cannot satisfy required text.
- `empty` requires zero returned records and no budget truncation. `withheld` additionally requires a current project warning. Missing matches have a different outcome from correct withholding.
- Forbidden text is checked first in authored text, questions, conditions and uncertainties. Generated citation lists, evidence file paths in Markdown links, file timestamps, imported revision metadata and page identifiers are excluded so an incidental number in a filename cannot count as an obsolete fact. Link labels and literal code examples still count. The checker still reads text added after these fields when an edited page is returned. Keep the archive’s Markdown section headings when reformatting. A question in a plain `## Question` section runs up to the next section. An answer under `## Answer` counts as authored text. If you remove all structural markers, the checker cannot reliably distinguish fields from free-form prose. Counts are mutually exclusive per case. A lack of room for the expected record is distinct from an intentional refusal.

Each CLI input file is limited to 9 MiB. Use the `check-memory` CLI action with `--file`, the Web **记忆测试** page, or `MemoryVault.projectCheck({ suite, baseline?, plan? })`. A baseline is the signed local `baseline` object from an earlier run or the output of `--snapshot`. Pass it back via `--baseline` with a local file. Compatibility requires the same suite, principal, tenant, project identity and vault. The receipt describes a previous run, not reconstructed historical knowledge. It never promotes an unreviewed preview to the baseline.

Reviewers can pass a signed proposed Wiki plan using `--plan` (the plan object or the response containing it) or run the comparison directly on the plan's review page. The checked proposal overlays authorized pages in memory and uses the same retrieval, dependency checks, scoring and budgets. Applying remains a separate decision. Comparisons show fixed checks and regressions. The CLI returns a failing exit status when the selected version fails (the proposed version when present). With `--ci` the command only prints aggregate counts, including on the failure path. Exit 1 means failed checks, 2 means an unavailable run. Local metadata and derived indexes may be refreshed. Neither the project nor canonical knowledge is edited.

These tests describe supplied context only. There are no provider calls, inferred task completions or estimates of production impact.
