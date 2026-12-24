# Dev Agent Harness

Version **0.4.0**, test execution contract **2.0**, coding request/artifact **3.0**. Execute one explicitly supplied
worker request and return one structured result. This package has no task queue,
project scope, planner, approvals, repository lifecycle, scheduling, retry policy
or worker supervision. Those functions live in
[Software Factory](https://github.com/munichdeveloper/software-factory).

```sh
npm ci --ignore-scripts
npm run build
node dist/cli.js run --input examples/request.json
```

The CLI also accepts JSON on stdin. `--output PATH` creates a result file without
overwriting an existing file. Invalid input exits 2 without logging its contents.
A valid terminal worker result, including failure, exits 0: the caller decides
what that status means and whether another execution should be scheduled.

Library callers can import `execute` and the request/result schemas from
`dist/index.js`. The bundled test worker computes a real digest and supports
deterministic failure/block outcomes. A trusted handler can be passed to `execute` explicitly;
repository content is never loaded as executable code.

Per-run capability, input, timeout, cancellation, output-size and result-schema
checks are enforced. The library deadline is cooperative; the SF process adapter
also applies a hard subprocess deadline. This runtime is not an OS sandbox for
arbitrary hostile code. The test CLI requires no GitHub or OpenAI credentials.

The root composite Action executes one real **Codex** coding request on a disposable
Linux runner. It pins the official `openai/codex-action` and Codex CLI 0.167.0,
runs with the `:workspace` permission profile as a separate non-sudo account, and
passes the OpenAI key only to the official Responses API proxy. A per-run watchdog
enforces the requested deadline. The caller must also set a job timeout (35 minutes
maximum), checkout the exact `baseSha` to `target` with `persist-credentials: false`,
and grant only contents-read permissions to this job. No repository-write token
belongs in the execution job. Model and reasoning effort are explicit request fields.

The Action returns a schema-validated result and a bounded base64 file manifest
(100 files / 5 MB maximum), including additions, deletions and committed changes.
Collection also runs under the restricted account, because Git configuration and
filters are untrusted after agent execution. No GitHub writes occur here. Callers
must validate paths/correlation and authorize publication in a fresh job; SF provides
that integration. Coding success is an implementation proposal, not review or merge.

Commands cannot open sockets by default. `codex exec` would trust a writable checkout and load its
`.codex/config.toml`, which can start host processes outside the command sandbox (for example
`mcp_servers`) with ordinary network and a path to the API proxy. Every run therefore seeds
`/home/codex-worker/.codex/config.toml` with the checkout marked untrusted before Codex starts: project-level
Codex configuration, hooks and exec policies of the target repository are not loaded, `AGENTS.md` still is.
`scripts/test-coding-home.sh` shows with a real `codex exec` against a stand-in API that such a server is
started without the entry and not with it.

With `loopback: 'true'` (default `false`) commands run in a
private network namespace that only has `lo`: a dev server and a headless browser test on 127.0.0.1
work, while other addresses, DNS and the host loopback with the API proxy stay unreachable. This uses
Codex's experimental managed networking (`features.network_proxy`) with an empty domain allowlist.
Because a profile with network enabled is unrestricted without that feature, the Action also
verifies the isolation with a probe before
the model starts, and limits the account to loopback without DNS through `iptables`. That last layer
alone would not hide the API proxy. Codex aborts a whole command when its managed proxy refuses a
request, so commands start without proxy variables (`BASH_ENV` in `scripts/loopback-commands.bash`)
and with npm and Next.js update checks and telemetry off: incidental lookups then fail fast inside
the namespace and the command goes on. Unix sockets stay denied, because host sockets such as the
DNS resolver's would be reachable through them; Chrome and full Chromium need one and cannot start,
Playwright's headless shell (the default `chromium` in headless mode) can. `browser-cache` names a
directory of Playwright browsers the caller installed under `RUNNER_TEMP` or `HOME` (for example
`npx playwright install --only-shell chromium`); it is bind-mounted read-only at
`/home/codex-worker/.cache/ms-playwright`. Set both only in the reviewed caller workflow, never from
the request. `scripts/test-coding-loopback.sh` exercises both on a runner without API credentials,
including a Playwright test against a local server inside a real `codex exec`.

### Codex on a ChatGPT subscription

Instead of `openai-api-key` the caller may pass `chatgpt-access-token` and `chatgpt-account-id`: the short-lived access
token of a ChatGPT login and its account id (the Software Factory broker hands them out per run; the refresh token never
leaves the broker). Passing both credentials fails the run. The Codex Action then gets a placeholder key, and its
Responses API proxy forwards to `src/chatgpt-proxy.ts` (runner account, 127.0.0.1). That proxy swaps the placeholder for
the token, adds the account id, sends `store: false`, and forwards to the Codex backend of ChatGPT
(`chatgpt.com/backend-api/codex/responses`). It accepts only `POST /v1/responses` and refuses every tool type the server
would execute (only `function`, `custom` and `local_shell` pass). The worker account never sees the token; the run
counts against the subscription's usage limits. Upstream errors (usage limit, expired token) appear as
`diagnosis chatgpt proxy:` lines at the end of the job.

### Claude Code worker

A request with `worker: "claude"` runs the pinned Claude Code CLI (`@anthropic-ai/claude-code`, version in
`action.yml`) in print mode as the separate non-sudo account `claude-worker`, with the request's `model`
(`claude-…`, for example `claude-opus-5-6` or `claude-sonnet-5-6`) and `effort` (`low` to `max`; `max` is Claude only).
The caller passes `anthropic-api-key`, or instead `claude-oauth-token`, the long-lived OAuth token of a Claude
subscription (`claude setup-token`); `openai-api-key` is then not needed, and the reverse for Codex. Passing both
Claude credentials fails the run. With the OAuth token Claude Code runs in OAuth mode against the proxy, which sends
the token upstream as `Authorization: Bearer` with the `oauth-2025-04-20` beta flag instead of `x-api-key`; the
run then counts against the subscription's usage limits, and `total_cost_usd` is Claude Code's list-price estimate,
not a charge.

- **Credential**: the key (or OAuth token) goes only to `src/claude-proxy.ts`, which runs as the runner account on 127.0.0.1 and
  injects it upstream. The worker gets the proxy address and a placeholder key. The proxy forwards only
  `POST /v1/messages` (and `count_tokens`) with Claude models, and refuses server-side tools (web search, web fetch,
  code execution), `mcp_servers` and `container`, because those would reach the network on the agent's behalf.
- **Network**: an `iptables` chain for the account allows only the proxy port on 127.0.0.1, and with `loopback: 'true'`
  also other loopback ports (no DNS). Everything else, including IPv6, is rejected; a preflight checks that the API
  host and an outside address are unreachable for the account before the model starts. Unlike Codex there is no
  separate network namespace: with `loopback` the commands share the host loopback, so do not run other services on
  the loopback of a self-hosted runner. Commands can reach the proxy and so use the run's model budget, never the key.
- **Package registries** (`registries`, from the Software Factory's `sf-context sandbox registries` entry): the chain
  also allows the port of `src/registry-proxy.ts`, a second proxy of the runner account on 127.0.0.1. It forwards only
  `GET`/`HEAD` to the hosts of its fixed allowlist (registry.npmjs.org, Maven Central, GitHub Packages), named in the
  first path segment, over HTTPS; it resolves DNS itself, so the account still has none. For GitHub Packages the proxy
  adds the `packages-token` (the job token with packages read) itself; the worker's files and environment never hold
  it. Redirects are followed only to allowed hosts and `*.githubusercontent.com`, without the token. The worker gets
  `npm_config_registry` (with `replace-registry-host=always`, so lockfile URLs go through the proxy too), `MVNW_REPOURL`
  and a `~/.m2/settings.xml` with mirrors for `central` and the GitHub Packages repositories of the checkout's poms.
  The proxy logs status, host and path of each request. The Codex worker stays offline with `registries` for now.
- **Checkout configuration**: `--setting-sources user`, `--settings` from the run directory with all hooks disabled,
  and `--strict-mcp-config` keep the checkout's `.claude/settings*.json` hooks and `.mcp.json` servers from loading;
  its `CLAUDE.md` is not loaded either, the prompt tells the worker to read the project instructions.
- **Tools**: `--tools` limits the worker to `Bash`, `Read`, `Edit` and `Write` (plus `StructuredOutput` for the result),
  because every tool definition is sent with each request. `WebFetch` and `WebSearch` stay disallowed.
- **Result**: the runner captures the stream (`--output-format stream-json --json-schema`) outside the worker's reach,
  logs only the names of the tools used, and collection validates the final structured output like the Codex message.

- **Spend cap**: an optional `limits.maxCostUsd` in the request becomes `--max-budget-usd`; Claude Code then stops
  with the result subtype `error_max_budget_usd`. Codex has no such limit.
- **Time limits**: besides the hard deadline (`limits.timeoutMinutes`; `scripts/coding-deadline.sh` kills the account
  then), a Claude run has two softer limits, set in `scripts/claude-run.sh`:
  - *Per Bash call*: `BASH_DEFAULT_TIMEOUT_MS` (5 minutes) and `BASH_MAX_TIMEOUT_MS` (10 minutes, the most the agent
    may ask for). Claude Code stops a longer command itself and the agent can react, so one hanging command cannot
    use up the run.
  - *Graceful end*: 3 minutes before the hard deadline a watchdog records the tool call that is still running, then
    stops Claude Code (SIGTERM, SIGKILL 15 seconds later). The run then ends with the result status `failed`, error
    `CODING_DEADLINE` and a summary naming that call (tool name and the first 200 characters of its command or file,
    secret-shaped values masked); the step log has the same line (`diagnosis: CODING_DEADLINE: last tool call …`)
    and the usage record the outcome `coding_deadline`. Changes made until then are collected as usual. The
    remaining minutes leave room for collection before the hard kill.

`scripts/test-claude-run.sh` runs a real Claude Code run against a stand-in API in CI, without API credentials, once
with an API key, once (`HARNESS_TEST_CREDENTIAL=oauth`) with an OAuth token, and once
(`HARNESS_TEST_SCENARIO=deadline`) with a hanging command that reaches the graceful end.

### Token usage

Every run that got past preparation leaves `usage.json` (action output `usage`, schema `usageRecordSchema` in
`src/usage.ts`), also when the agent failed, timed out or hit its spend cap. It is written by the runner account:

- **Claude**: the credential proxy reads the `usage` the API returns in each `POST /v1/messages` response (streamed
  or not) and keeps a running total in `proxy-usage.json`, rewritten after every response, so a killed run still
  reports what it used. Claude Code's own result line adds its dollar estimate (`total_cost_usd`), turns, duration and
  outcome; these are `null` when the run ended without a result line.
- **Codex**: the last cumulative `token_count` of the worker's session log; Codex reports no dollar cost.

The step logs one line `usage: worker=… model=… requests=… input=… output=… cache_read=… cache_write=… cost_usd=…
turns=… outcome=… budget_usd=… trace=… first_request_input=… diff_files=…`. The caller decides what counts as too much.

The optional `insight` field (`src/insight.ts`) says what the run did, for the Software Factory's cost evaluation:
the tool trace in order (tool name, workspace-relative file or the first word of a shell command, whether the result
was an error; at most 1000 entries), the input tokens of the first request (the fixed context every request carries),
the output tokens per assistant message, and the change size (added/removed lines per file against the base, untracked
files counted as new; at most 200 files). The whole field stays under 150 kB: a longer trace is cut from the end. Tool inputs and outputs, command arguments and file contents never enter it.
The trace is read from Claude Code's stream by the runner; Codex runs have an empty trace. The change size is measured
in the collection step as the worker account and copied out of its reach.

For GitHub App dispatches, a reviewed caller may set `trusted-bot-users` to the
explicit App bot login. The default is empty. Never derive this value from the
request, issue text, or `github.actor`; that would authorize an arbitrary actor.
This forwards the pinned official Codex Action's `allow-bot-users` input without
granting repository write permissions to the coding job. The Temporal caller
separately validates immutable inputs and requires its authenticated human gate.

The optional `.github/workflows/run.yml` is a reusable single-execution adapter,
with contents-read only and a structured result output. Its caller owns triggers,
dispatch, concurrency and persistence. Pin both workflow and `harness-ref` to the
same immutable commit. Software Factory uses the same standalone CLI protocol.

Checks: `npm run check`, `npm run test:coverage`, `npm run schemas`,
`npm audit --audit-level=moderate`. See [migration](docs/migration.md) and the
generated [request](schemas/request.schema.json)/[result](schemas/result.schema.json) schemas.
