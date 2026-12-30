# Explore MemoBranch locally

The `memobranch demo` command starts a loopback-only management console. It accepts an optional port and never accepts a vault path. Open the displayed URL and enter the session token locally. Treat the token as private. The library equivalent is `startDemo()`, which returns a URL, a token and a stop method.

1. Check Overview for the Atlas backup policy and pending recovery drill.
2. Review the pending candidate and decide whether to approve it. Return to Overview to see the updated counts.
3. Ask the Wiki about Atlas. The offline substitute selects source pages and quotes excerpts. It does not interpret the question or call a language model.
4. Capture a synthetic note and inspect the Git history. Stop with Ctrl+C to close the server and remove the temporary vault. A new run starts fresh.

Use only synthetic data. A crash or forced termination may leave a directory starting with `memobranch-demo-` in the system temporary directory. The demo creates its own master key and disables configured shared sources. It runs with admin access inside its own vault.

## Test an offline client

Use the separate [client check](context-layers.md) with the demo's `--check-client` option to exercise the installed MCP server. It reports approved results, expands one and checks that a pending-only query stays empty. It exits without starting Web or editing client settings.

## Usage dashboard

Overview shows local cumulative counts for eight operations, split by success, error and access denial. It requires admin permission, all scopes and secret clearance. The dashboard includes retries and counts only operations recorded by local telemetry. Preflight refusals and unrecorded events may be absent. These counters measure operations, not unique users, token consumption or charges. Use the [evaluation reports](../evaluation/README.md) for provider usage.

If an existing `.amem/metrics.json` is unreadable or malformed, the dashboard shows an error and the metrics endpoint returns no samples. MemoBranch skips statistic updates and preserves the file. Stop writers, keep a copy of the damaged file and restore a known-good copy to resume counting. Missed counts are not replayed.
