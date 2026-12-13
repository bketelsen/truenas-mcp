# truenas-mcp Overview

Living document. Rationale: [ADR-0004](../adr/0004-read-only-by-default.md),
[ADR-0005](../adr/0005-use-the-official-mcp-go-sdk.md),
[ADR-0006](../adr/0006-use-the-official-truenas-websocket-client.md).
Contracts: [specs/tools.md](../specs/tools.md),
[specs/api-audit.md](../specs/api-audit.md). Terms: [glossary.md](glossary.md).

## Purpose

truenas-mcp is an MCP (Model Context Protocol) server that exposes TrueNAS SCALE management capabilities to AI assistants. It connects to a TrueNAS SCALE instance (Goldeye/25.10+) via its WebSocket JSON-RPC API and presents storage, sharing, system, and app management as MCP tools over stdio transport.

Scope, as built:

- **1 appliance.** `--host` / `TRUENAS_HOST` names a single NAS; the server holds
  one connection to it. Multi-NAS management is out of scope.
- **TrueNAS SCALE only.** Goldeye (25.10) or later. TrueNAS CORE is out of
  scope.
- **WebSocket JSON-RPC only.** No REST client; TrueNAS deprecated REST and a
  newer appliance does not serve it.
- **stdio MCP transport only.** The binary is launched by an MCP client as a
  child process; it listens on no port.
- **API key authentication.** `--api-key` / `TRUENAS_API_KEY`, sent by
  `auth.login_with_api_key` over `wss://`. There is no username/password path
  and no multi-user model.
- **1 operator, personal tooling.** No publication, multi-tenancy or backwards
  compatibility promise beyond the released binary.

## Architecture

```
main.go                  Entry point — uses Charm fang CLI framework
├── cmd/
│   ├── root.go          Root cobra command (truenas-mcp)
│   └── serve.go         `serve` subcommand — connects to TrueNAS, starts MCP server
├── truenas/
│   └── client.go        WebSocket JSON-RPC client wrapper
└── server/
    ├── server.go         MCP server setup and tool registration
    ├── tools_system.go   System/disk/network query tools + shared schema helpers
    ├── tools_filesystem.go  Read-only stat and ACL type tool for paths below /mnt
    ├── tools_pool.go     ZFS pool tools
    ├── tools_dataset.go  Dataset list/get/create/delete tools
    ├── tools_snapshot.go Snapshot list/get/create/delete tools
    ├── tools_data_protection.go  Periodic snapshot task and replication task list tools, plus the periodic snapshot task create tool (allow-listed summaries; no secrets)
    ├── tools_scrub.go    Read-only scrub task and Pool scan report (allow-listed fields; threshold rule)
    ├── tools_rsync.go    Read-only rsync task report (allow-listed fields; no key material or job logs)
    ├── tools_snapshot_task_run.go  Periodic snapshot task run tool (dry run by default; pool.snapshottask.run once; state poll; snapshot verify)
    ├── tools_replication_task.go  Local replication task create tool (LOCAL PUSH only; plan checks a to f; dry run + plan hash guard; replication.create once)
    ├── tools_protection.go  Protection report: per-dataset snapshot task coverage, newest periodic snapshot age, replication, flags (read-only; size-capped)
    ├── tools_share.go    SMB and NFS share tools + shareIDProp (signed int64 schema)
    ├── tools_alert.go    Alert list/dismiss tools
    ├── tools_reports.go  Aggregated health report and job-list tools + shared result and cron schedule helpers
    ├── tools_app.go      App list/get/config/start/stop/restart/update/delete tools + update report
    ├── tools_app_configure.go  App configuration write tool (lossless deep-merge over app.config, then app.update)
    ├── app_config_json.go  Configuration-only JSON object decoder and exact numeric comparison
    ├── tools_app_compose.go  Custom (compose) app write tool (validate YAML, dry-run diff + hash guard, app.update once, wait for the job)
    ├── linediff.go       LCS-based unified line diff used by the compose tool (no external diff dependency)
    ├── jobs.go           Shared job wait (waitForJob: core.get_jobs poll loop) for the compose and snapshot task run tools
    └── params.go         Argument decoding (decodeArguments, the tools/call middleware rejectUndecodableArguments) and typed MCP parameter accessors
```

### Data Flow

1. CLI parses flags/env vars and calls `truenas.Connect(host, apiKey, tlsInsecure)` to open a WebSocket
2. `server.New(client, readOnly)` creates the MCP server (`*mcp.Server`), adds the receiving middleware `rejectUndecodableArguments`, and registers tools
3. `server.Run(ctx, s)` starts the MCP server on `StdioTransport`, blocking until disconnect
4. Each tool handler calls `client.Call(method, params...)` which:
   - Sends a JSON-RPC call over WebSocket with a 30-second timeout
   - Parses the response envelope, extracting `result` or `error`
   - Returns `json.RawMessage` which the tool handler pretty-prints as the MCP response

### Key Packages

| Package | Role |
|---------|------|
| `cmd` | CLI wiring via Cobra + Charm fang. Handles flag/env parsing. |
| `truenas` | Thin wrapper around `github.com/truenas/api_client_golang`. Defines the `Caller` interface and provides `Connect`, `Call`, `Close`. |
| `server` | MCP server construction and all tool definitions. Each `tools_*.go` file covers one domain. |
| `version` | Build metadata vars (`Version`, `Commit`, `Date`, `BuiltBy`) overwritten at link time via `-X`; defaults identify a plain `go build` as `dev`. Wired into fang via `WithVersion`/`WithCommit` in `main.go`. |

### Key Dependencies

| Dependency | Version | Purpose |
|-----------|---------|---------|
| Go | 1.27.5 | Language version (from `go.mod`) |
| `github.com/modelcontextprotocol/go-sdk` | v1.4.0 | MCP protocol implementation |
| `charm.land/fang/v2` | v2.0.1 | CLI framework (Cobra wrapper) |
| `github.com/spf13/cobra` | v1.10.2 | CLI command structure |
| `github.com/truenas/api_client_golang` | v0.0.0-20250820 | TrueNAS WebSocket JSON-RPC client |
| `go.yaml.in/yaml/v3` | v3.0.4 | Parse and canonically render a custom app's compose file |

## Key Patterns

### Caller Interface (Dependency Injection)

The `truenas` package defines a `Caller` interface:
```go
type Caller interface {
    Call(method string, params ...interface{}) (json.RawMessage, error)
}
```
`*truenas.Client` satisfies this interface. All server functions (`server.New()` and every `register*Tools` function) accept `truenas.Caller` rather than the concrete client. This enables testing with a `mockCaller` that injects canned responses without a real TrueNAS connection.

### Tool Registration Pattern

Tools are split into read and write registration functions per domain. `server.New`
(`server/server.go`) calls these always:

- `registerHealthReportTools`, `registerSystemTools`, `registerPoolTools`,
  `registerDatasetReadTools`, `registerSnapshotReadTools`,
  `registerDataProtectionReadTools`, `registerScrubReadTools`, `registerRsyncReadTools`,
  `registerProtectionReportTools`,
  `registerShareReadTools`, `registerAlertReadTools`, `registerAppReadTools`,
  `registerJobReadTools`

and calls these only when `readOnly` is false:

- `registerDatasetWriteTools`, `registerSnapshotWriteTools`,
  `registerDataProtectionWriteTools` (which also calls
  `registerSnapshotTaskRunTool`), `registerShareWriteTools`,
  `registerAlertWriteTools`, `registerAppWriteTools`,
  `registerAppConfigureTools`, `registerAppComposeTools`

Report-style read tools are registered alongside the domain tools: `tools_reports.go` provides the aggregated health report plus job listing, and `tools_app.go` includes the read-only app update report as well as the app update write tools.

`tools_filesystem.go` provides `truenas_filesystem_stat`, a read-only Tool that validates and cleans a path below `/mnt`, then joins `filesystem.stat` metadata with the simplified ACL type from `filesystem.getacl`. It rejects a path that resolves outside `/mnt` before it requests ACL data.

`truenas_scrub_task_list` joins `pool.scrub.query` with `pool.query`, both without parameters, and filters an optional exact Pool name in the Server. It projects tasks and scans onto allow-listed fields, sorts by id, and reports enabled-task coverage, unknown Pool ids and finished scrub ages. It uses the smallest enabled task threshold and the TrueNAS 27.0 `threshold - 1` day rule, without rounding the comparison. A resilver or unfinished scan hides the last finished scrub date. See the [tool contract](../specs/tools.md#truenas_scrub_task_list) and [source audit](../specs/api-audit.md).

`truenas_rsync_task_list` (`server/tools_rsync.go`) reads `rsynctask.query`, with no parameters or the filter `id =` for 1 task. It builds each task from an allow-list and reports `job` as `{id, state, time_started, time_finished, error}`, with the times through `wireDatetime`. An `ssh_credentials` credential shows only its id and name, because its `attributes` can hold key material; `extra`, the job arguments and the job logs stay with the middleware. `locked` follows the source: the task path is inside a locked encrypted Dataset, so TrueNAS skips the run. The summary lists disabled, failing, running, locked and never-run task ids. See the [tool contract](../specs/tools.md#truenas_rsync_task_list) and [source audit](../specs/api-audit.md).

Both app read reports are projections, not pass-throughs. `truenas_app_list` maps every `app.query` entry through `summarizeApp` (`server/tools_app.go`) onto `name`, `id`, `state`, `version`, `human_version`, `latest_version`, `latest_app_version`, `upgrade_available`, `image_updates_available`, `custom_app`, `migrated`, `action_required`, `portals`, plus `train` from `metadata.train` and `containers` (the container count) from `active_workloads.containers`; `notes`, `metadata`, `active_workloads` and `config` are dropped, and the entries are sorted by name under `summary.apps_total`. The raw payload was about 104,700 characters for 13 apps, and the Pi Pocket MCP client cuts a tool result at 40,000 characters (first and last 20,000 kept), so on 2026-11-02 only 7 of 13 apps reached the caller. `TestAppList_StaysUnderClientCutoff` in `tools_app_test.go` reproduces that size and pins the result under 40,000 characters. `truenas_app_get` remains the full-detail call for one app.

`truenas_protection_report` (`server/tools_protection.go`) is a Report in the
[glossary](glossary.md) sense: it joins `pool.dataset.query`,
`pool.snapshottask.query`, `replication.query` and `pool.snapshot.query` on the
server and returns one row per dataset. The coverage rules mirror zettarepl: a
task covers its own dataset, and with `recursive` every descendant that is not an
exclude entry or below one. The size cap is enforced in the tool
(`protectionReportMaxChars` = 36,000), because on 2026-11-02 the live NAS had 114
visible datasets and the indented report was about 33,000 characters. The design
and its rules are in [plans/2026-11-02-protection-report.md](../plans/2026-11-02-protection-report.md); see
[specs/tools.md](../specs/tools.md) for the output.

Each tool is defined inline with `s.AddTool(&mcp.Tool{...}, handlerFunc)`. The handler uses typed accessors from `server/params.go` to read MCP arguments, calls the TrueNAS API, and returns pretty-printed JSON.

Every tool also sets `Annotations: &mcp.ToolAnnotations{...}` (go-sdk v1.4.0 field types: `ReadOnlyHint bool`, `DestructiveHint *bool`, `IdempotentHint bool`, `OpenWorldHint *bool`, `Title string`; the pointers use Go 1.26 `new(false)` / `new(true)`). Rules, enforced by `server/annotations_test.go`:
- `Title` is always set, and `OpenWorldHint` is always `new(false)` — the only world is the one appliance.
- Tools registered in read-only mode set `ReadOnlyHint: true`.
- Write tools set `ReadOnlyHint: false` and an explicit `DestructiveHint` (the MCP default when omitted is true). `true` means the call can lose data or settings or is hard to undo (deletes, `truenas_app_configure`, `truenas_app_compose_update`, `truenas_app_delete`, `truenas_app_update`, `truenas_app_update_all`, `truenas_snapshot_task_create`, `truenas_snapshot_task_run`, `truenas_replication_task_create`); `false` means additive or recoverable.
- `IdempotentHint: true` only when a repeat call with the same arguments has no further effect on the appliance.
- Non-obvious classifications carry a trailing one-line comment explaining why (e.g. app updates stay destructive even though `upgradeApp` sends `snapshot_hostpaths: true`, because `app.rollback` restores only the ix-volumes snapshot and host-path snapshots need a manual ZFS rollback; `truenas_app_start` is not idempotent because `app.start` always runs `compose up --force-recreate`).

Clients such as agent harnesses use these hints to decide what needs human confirmation (run read-only tools freely, always confirm destructive ones). A new tool must be added to `wantToolHints` in `server/annotations_test.go`, or the tests fail. A new write tool also goes into the class table of `site/content/guides/enable-writes.md`, and a destructive one into the "Destructive tools" table of `site/content/reference/tools.md`.

### App Upgrade Snapshots

`truenas_app_update` and `truenas_app_update_all` both go through `upgradeApp` in `server/tools_app.go`, which calls `app.upgrade(name, {"app_version": "latest", "values": {}, "snapshot_hostpaths": true})` and returns the job ID. `tools_app_test.go` asserts `snapshot_hostpaths` is `true` on every `app.upgrade` call. The middleware default is `false` (`api/v25_10_0/app.py` `UpgradeOptions`). Behavior in the TrueNAS 25.10 middleware (checked at `TS-25.10.0`; the snapshot and rollback logic is unchanged through `TS-25.10.7`):

- `app.upgrade` (`plugins/apps/upgrade.py`) refuses stopped apps and apps with no upgrade before doing anything. Then `take_snapshot_of_hostpath_and_stop_app` lists host paths, stops the app, and, when `snapshot_hostpaths` is true, snapshots each host path's dataset as `<dataset>@ix-app-upgrade-<app>-<old version>` (`get_upgrade_snap_name` in `plugins/apps/utils.py`).
- Host paths come from `app.get_hostpaths_datasets` (`plugins/apps/resources.py`): every container mount source in `active_workloads.volumes` not under `/mnt/.ix-apps/`, resolved by `paths_to_datasets_impl` (`plugins/zfs_/utils.py`). That function statx()es the path and reads the mount's source, so a subdirectory resolves to the dataset that contains it. Paths not on ZFS, on the boot pool, or that fail to stat map to `None` and are skipped with a debug log. The upgrade continues, so `true` does not make upgrades fail for host paths that are not datasets.
- Snapshots are non-recursive (`pool.snapshot.create` default), so child datasets under a host path are not captured. If a snapshot with that name already exists it is kept rather than replaced. That dedupes several host paths in one dataset, but a retried upgrade from the same version reuses the older snapshot. A failed snapshot fails the job with the app already stopped.
- Custom apps (and `ix-app` image-only updates) take an early image-pull-and-redeploy branch with no snapshots at all.
- ix-volumes are snapshotted separately and unconditionally: `<ix-volumes ds>@<old version>`, recursive, replacing any existing one.
- `app.rollback` (`plugins/apps/rollback.py`) rolls back only `<ix-volumes ds>@<version>` (when `rollback_snapshot` is true). It never touches `ix-app-upgrade-*` snapshots, and nothing in the middleware deletes them.

That last point is why both update tools keep `DestructiveHint: true`. Host-path data is now recoverable, but only by a manual `zfs rollback` of the whole dataset, which also reverts other apps that share the dataset and destroys newer snapshots. The site page [App updates and recovery](../../site/content/guides/app-updates.md) is the user-facing version of this. Do not mark the update tools non-destructive unless the server also gains a tool that restores the host-path snapshots, or TrueNAS's rollback starts doing it.

### Custom App Compose Updates

`truenas_app_compose_update` (`server/tools_app_compose.go`) is the only tool that writes a custom (compose) app. `truenas_app_configure` keeps refusing custom apps, because their definition is not a set of schema values but one compose object, `custom_compose_config`, which `app.update` replaces whole. The middleware role for that call is `APPS_WRITE`. The tool is registered only with `--enable-writes`, next to `registerAppConfigureTools` in `server/server.go`.

Why each part exists:

- YAML validation (`parseCompose`) runs before the stored compose is read. It refuses empty text, a parse error, more than 1 document, a non-mapping top level, a mapping key that is not a string at any depth, a cyclic alias, a missing or empty `services` mapping, and a service that is not a mapping. The tree walk (`checkComposeTree`, `checkNode`) keeps the nodes on the current path, so an alias back to one of them is a `cyclic alias`, and it keeps the nodes already checked, so an anchor shared by many aliases costs one visit and a "billion laughs" document cannot make it exponential — the yaml decoder's own aliasing limit usually refuses such a document first. `resolveAlias` returns nil instead of looping on a cycle. The same walk calls `checkScalar` on the node, before any value exists, and refuses a float that is infinite, NaN, or has no fraction and is 2^53 or more in absolute value, and an integer that does not fit `int64`; the decoder would already have rounded `9007199254740993.0` to `9007199254740992`. The value is normalized through `json.Marshal` and a `json.Decoder` with `UseNumber()`, and the object — not the text — goes to the diff, the hash and `app.update`, so the appliance gets exactly what the caller saw.
- Numbers keep their exact form (`convertJSONNumbers`, `numberValue`): `int64` for an integer literal that fits, a refusal that names the value for a larger integer literal, and `float64` otherwise, except a float of 2^53 or more with no fraction, which is refused. A plain `float64` decode would turn `9007199254740993` into `9007199254740992` in the hash, the diff and the payload. The stored compose from `app.config` is decoded the same way; a number it cannot carry exactly is refused before any write.
- `canonicalYAML` renders both sides with a `yaml.v3` encoder at 2-space indent. `yaml.v3` sorts map keys (digit-aware), so equal content gives equal text whatever the key order or YAML style. The identical check and the hash therefore compare content only.
- `current_sha256` is the hex SHA-256 of the canonical stored compose. A write must pass it as `expected_sha256`; a missing or different value is refused with the current hash in the message, so a caller cannot apply a compose it never previewed, and a compose that changed after the preview cannot be overwritten silently.
- `unifiedDiff` (`server/linediff.go`) is a small LCS line diff: common prefix and suffix are copied, the middle comes from a dynamic-programming LCS table capped at 4M cells, and hunks carry 3 context lines with `--- current` / `+++ proposed` headers. There is no diff dependency.
- `app.update` is called once and never replayed. A transport error leaves the job state unknown, and the middleware keeps no previous compose, so the error tells the caller to check `truenas_jobs_list` instead of running the tool again.
- The job wait (`waitForJob` in `server/jobs.go`, shared with `truenas_snapshot_task_run`) polls `core.get_jobs` every `jobPollInterval` (2 seconds; a package variable so tests use milliseconds) until `SUCCESS`, `FAILED`, `ABORTED`, the deadline or context cancellation. The context and the deadline are checked before each poll, and the wait between polls is the smaller of `jobPollInterval` and the time left, so no poll starts after the deadline. `truenas.Caller` takes no context, so a poll call cannot be stopped: each poll runs in its own goroutine and sends its result to a channel with room for 1, so a cancel or the deadline ends the wait at once and the abandoned poll finishes in the background with its result dropped. An abandoned poll is a read only, and `app.update` is never called again. A failed poll is a read and is retried; its error is kept for the final message. `composeJobWait` (a package variable) replaces `timeout_seconds` in tests, because the smallest allowed timeout is 30 seconds.
- The full previous compose is `current_compose` of the dry run and `previous_compose` of a successful write; TrueNAS keeps no copy. The `FAILED`/`ABORTED` error says to send that complete compose back with this tool to roll back. A unified diff is not a full copy, so it is never offered as the rollback source.

### Running a Periodic Snapshot Task

`truenas_snapshot_task_run` (`server/tools_snapshot_task_run.go`) runs 1 periodic snapshot task now with `pool.snapshottask.run` (role `SNAPSHOT_TASK_WRITE`). It is a dry run unless `confirm` is `true`, and the dry run applies the same checks (task exists, task enabled) and lists the replication tasks the run starts. The write is called once and never again. Just before the call it checks the context and reads the task again: that state is the baseline, and a task that is `RUNNING` then is refused. In TS-25.10 and TS-27.0 the method returns `null` and the snapshot is made later by zettarepl; in middleware master it is a job and returns the job id, which the tool waits for with `waitForJob`. Either way, the tool then polls `pool.snapshottask.query` until the task state shows a datetime after that baseline with `FINISHED` or `ERROR`, and it verifies the reported `last_snapshot` with `callSnapshot`, bounded by the context and by the time left to the deadline or at least `snapshotVerifyFloor` (5 seconds), so the verification can end up to 5 seconds after the run deadline. A same `last_snapshot` with a newer datetime means the name already existed (`already_existed: true`). zettarepl retention prunes only the snapshots whose time matches the schedule of a task, so the snapshot of a run off the task's schedule is never pruned by that task (another task on the dataset with the same naming schema and a matching schedule can prune it); the description and the dry-run note say so. Details in [specs/tools.md](../specs/tools.md).

### Creating a Local Replication Task

`truenas_replication_task_create` (`server/tools_replication_task.go`) creates a PUSH replication task with the `LOCAL` transport (role `REPLICATION_TASK_WRITE`, the `role_prefix` of `plugins/replication.py`), bound to existing periodic snapshot tasks: zettarepl runs the replication after each run of those tasks, so `auto` is sent as `true`. Only the local transport is offered. A remote replication would need SSH credentials or an encryption key, and the tool deliberately has no path that sends either; a `transport` other than `LOCAL` is refused, also on a dry run. The target dataset must not exist yet, because zettarepl creates it on the first run, and a path that `pool.dataset.query` hides (a boot-pool dataset, or 1 whose path holds `/.system`, `/ix-applications/` or `/ix-apps`) is refused for the target, the sources and the excludes, because a hidden dataset would always look absent. Together with the checks against every other task's tree, that rule keeps a run of the new task out of data that an existing task already replicates. Before any write, the tool reads `pool.snapshottask.query` and `replication.query` (both with no parameters, to see every task) and `pool.dataset.query` (1 flat query with the filter `id in` for the sources, the target and the target's parent), then runs its checks. Each refusal names the task or dataset that blocks the plan. The plan hash covers the payload, every snapshot task (`state` left out, so a run of a task does not change the hash), every replication task and the found dataset ids, so a write must repeat the dry run's `plan_sha256` as `expected_sha256`, and a change of the arguments or of the appliance in between is refused. `replication.create` is then called once with the payload as its only parameter and never replayed; the summary of the created task is an allow-list, so `encryption_key`, `encryption_key_location` and the attributes of any `ssh_credentials` never reach the result. Details in [specs/tools.md](../specs/tools.md).

### Read-Only Mode

Read-only mode is the default, and the rule is the one recorded in
[ADR-0004](../adr/0004-read-only-by-default.md). Running `truenas-mcp serve`
without enabling writes registers the read-only Tools. An explicit
`--enable-writes` or `TRUENAS_ENABLE_WRITES=true` adds the write Tools and
keeps the read-only Tools registered. Without that opt-in, a write Tool
cannot be listed or called: it is absent from `tools/list`, and a
`tools/call` for it fails. The current inventory, Tool by Tool and with its
registration mode, is the canonical [tool catalog](../specs/tools.md).

`TRUENAS_ENABLE_WRITES` is parsed with `envBool`, so common true values (`1`, `true`, `yes`, `on`) opt in and common false values (`0`, `false`, `no`, `off`) keep the default read-only behavior.

### Schema and Parameter Helpers

`tools_system.go` defines shared schema/result helpers used across tool files:
- `schema()`, `noArgs()` — build MCP input schema objects
- `stringProp()`, `numberProp()`, `boolProp()`, `objectProp()`, `arrayProp()` — property builders
- `jsonResult()` — wraps raw JSON as pretty-printed MCP text content

`tools_reports.go` defines the shared result helpers that the tool files use:
- `jsonValueResult()` — formats any value as pretty-printed MCP text content
- `queryRows()` — checks one middleware query call and decodes its rows; a call error reads `<label>: <error>` and a decode error `parsing <label>: <error>`, both wrapped (used by the scrub and protection report tools)
- `cronScheduleSummary()` — projects the five cron fields, keeping missing values as null, for the [rsync](../specs/tools.md#truenas_rsync_task_list) and [scrub](../specs/tools.md#truenas_scrub_task_list) reports
- `callSection()` — calls one middleware method and decodes its answer into `any`, with the error returned unwrapped (used by `truenas_health_report` for each of its sections)

`server/params.go` decodes MCP arguments and defines typed accessors for them:
- `decodeArguments()` — decodes `req.Params.Arguments` into `map[string]any`. Absent arguments and a JSON `null` give an empty map. Arguments that are not a JSON object are an error (`arguments must be a JSON object`), and so is a value that does not decode, such as the number `1e309` (out of `float64` range). The whole object is decoded into `map[string]any`, so every occurrence of a duplicate key is checked, not only the last one that the map keeps. The error is `parameter "<key>" does not decode` for the first key, in sorted order, whose kept value fails, and `arguments do not decode` when only an earlier occurrence of a duplicate key fails
- `rejectUndecodableArguments()` — receiving middleware that `server.New` adds with `AddReceivingMiddleware`. For every `tools/call` it runs `decodeArguments()` and returns the error to the client before the Tool handler runs, so before any middleware call. Without it, `parseArgs()` would read such a call as a call with no arguments, and an optional filter (for example `dataset` of `truenas_snapshot_task_list`) would disappear. Guard tests: `server/arguments_test.go`
- `parseArgs()` — the decoded arguments for the accessors below; it has no error return, because the middleware has already refused arguments that do not decode
- `requireString()`, `optionalString()`
- `requireFloat64()`, `optionalFloat64()`
- `requireShareID()` — for SMB/NFS deletion only: reads raw `id` as a JSON integer literal and parses directly to `int64`; reports a missing required `id` for omitted/null arguments or an omitted/null field; refuses non-numbers, decimal/exponent notation and overflow before any middleware call
- `optionalBool()`
- `strictBool()`, `strictStringList()` — for tools that must refuse a present argument of the wrong type
- `requireObject()` — returns a required JSON object argument as `map[string]any`, or an error when it is absent or not an object (used by `tools_data_protection.go`; the configuration tool uses the lossless decoder below)

`tools_share.go` defines `shareIDProp()` for both share deletion schemas:
`integer`, minimum `-9223372036854775808`, maximum `9223372036854775807`.
These are the Server's signed int64 conversion bounds, not a claim about valid
Appliance IDs. Decimal points and exponent notation are refused even when
the value is mathematically an integer.

`tools_app_configure.go` defines configuration helpers:
- `deepMerge()` — objects merge recursively; arrays, scalars and null replace whole
- `changedPaths()` — sorted changed leaves; arrays count as 1 path and compare recursively with `configValuesEqual()`
- `stripReserved()` — removes the top-level `ix_*` fields regenerated by TrueNAS
- `sortedKeys()` — stable section names for the unknown-section error

`app_config_json.go` is scoped to catalog app configuration:
- `decodeConfigObject()` — a `json.Decoder` with `UseNumber()` reads exactly 1 complete object; null, malformed JSON and trailing data are errors. Both stored `app.config` and incoming raw arguments use it; the latter have already passed the unchanged global `decodeArguments()` guard
- `configValuesEqual()` — recursive object/array comparison with exact semantic equality for JSON numbers, including `1`, `1.0` and `1e0`; it never converts numbers to float64
- `normalizedConfigNumber()` — normalizes a validated number to a signed coefficient and a decimal exponent held as `big.Int`. It never expands powers of 10; storage depends on token length rather than exponent magnitude

`optionalBool()` returns false for an absent key or a value that is not a boolean. The SDK does not validate arguments against `InputSchema`, so a new write tool should use `strictBool()` and `strictStringList()` for any argument whose default would change the effect of the call (`truenas_snapshot_task_create` needs this for `dry_run`, `enabled`, `allow_empty`, `recursive`, and `exclude`). A JSON `null` counts as absent in both helpers.

App delete reads `remove_ix_volumes` and SMB create reads `guest_ok` with
`strictBool(req, field, false)`. Omitted/null means false; otherwise only JSON
booleans are accepted. Strings, numbers, arrays and objects produce the
field-specific `parameter "<field>" must be a boolean` error before any
middleware call, including app delete's `app.query`. App delete still requires
an exact-name `confirm` for previews and writes. SMB guest access still uses
`LEGACY_SHARE` with the validation-only legacy fallback described in the
[SMB create contract](../specs/tools.md#truenas_smb_create-write).

App delete and configure read `dry_run` with `strictBool(req, "dry_run", false)`
before any middleware call. Absent/null means false; malformed strings
(including empty), numbers, arrays and objects are refused. NFS create reads
both `hosts` and `networks` with `strictStringList()` before any middleware
call. Absent/null/empty lists omit the corresponding restriction; valid
nonempty string lists pass through unchanged. A non-array or mixed-type list
is refused, not silently dropped. The
[tool spec](../specs/tools.md#share-tools-tools_sharego) pins these contracts.

Use these helpers instead of manually unpacking `req.Params.Arguments` in each tool.

### Dataset Path Helpers

Two helpers hold the rule for a dataset path below another one, so that a sibling whose name only starts with the same text (`tank/data2` beside `tank/data`) never counts:
- `within()` in `tools_replication_task.go` — whether a path is a root itself or a dataset below it (used by `truenas_replication_task_create` and `truenas_protection_report`)
- `taskCovers()` in `tools_protection.go` — whether a snapshot task or replication root, with its recursive flag and exclude list, covers a dataset, and whether an exclude entry hides it (used by `truenas_protection_report` and `truenas_replication_task_create`)

### Lint Compliance: Intentionally Ignored Errors

The codebase uses explicit blank-identifier assignments to satisfy `errcheck` lint rules for errors that are intentionally not handled:
- `_, _ = fmt.Fprintf(...)` for stderr status messages where write failures are not actionable
- `_ = api.Close()` for cleanup in error paths and deferred closes where close errors cannot be meaningfully handled

### JSON Number Handling

The global MCP argument guard still decodes into `map[string]any` with
`float64` numbers and rejects every value that does not decode, including an
earlier duplicate-key value of `1e309`. It does not provide lossless numeric
values to handlers. Do not cast a float64 to a destructive-operation ID:
`requireShareID()` rereads raw JSON and forwards an exact `int64`, including
`9007199254740993`.

Catalog app configuration rereads incoming raw `values` and stored
`app.config` through `decodeConfigObject()`. `json.Number` retains the exact
numeric tokens, including nested array values, large integers, precise
decimals and tiny nonzero numbers. `jsonValueResult()` and `json.Marshal`
keep those tokens in previews and `app.update` payloads. Semantic numeric
no-ops are refused on writes and show no changed paths on previews. This is
not a change to unrelated read handlers or the custom-compose numeric path.
See the [configuration contract](../specs/tools.md#truenas_app_configure-write)
and [offline payload checks](../specs/api-audit.md#offline-safety-regression-checks-2026-11-19).

### TrueNAS API Mapping

Tools map directly to TrueNAS JSON-RPC methods. The naming convention is:
- Tool: `truenas_<domain>_<action>` (e.g., `truenas_dataset_create`)
- API method: `<service>.<action>` (e.g., `pool.dataset.create`)

Query tools typically pass filter arrays like `[["field", "=", value]]` to the API.

### Error Handling

The `Client.Call` method checks for errors at two levels:
1. WebSocket/transport errors from the underlying client
2. JSON-RPC level errors in the response envelope (`error` field)

Tool handlers wrap API errors with context (e.g., `fmt.Errorf("pool.query: %w", err)`).

## Configuration

| Source | Variable/Flag | Description |
|--------|--------------|-------------|
| Flag | `--host` | TrueNAS host address (e.g., `truenas.local`) |
| Env | `TRUENAS_HOST` | Same as `--host` |
| Flag | `--api-key` | TrueNAS API key |
| Env | `TRUENAS_API_KEY` | Same as `--api-key` |
| Flag | `--enable-writes` | Opt in to registering tools that create, delete, or modify TrueNAS resources |
| Env | `TRUENAS_ENABLE_WRITES` | Same as `--enable-writes` |
| Flag | `--tls-insecure` | Skip TLS certificate verification |
| Env | `TRUENAS_TLS_INSECURE` | Same as `--tls-insecure` |

Flags take precedence over defaults; env vars are used as default values for flags (via `envOrDefault` and `envBool` in `cmd/serve.go`). Writes are disabled by default.

### Connection Details

- `Client.Call` serializes access and probes with `core.ping` before each operation. A failed probe closes the stale connection and dials/authenticates again using the original connection settings.
- A transport failure during the operation invalidates the connection but does not replay the operation. This prevents duplicate writes when a response is lost. Explicit `Close` is terminal.
- `truenas/client_test.go` covers stale connections, failed reconnects, no write replay, terminal close, and concurrent callers; run with the race detector.
- WebSocket URL: `wss://<host>/api/current`
- TLS certificate verification is enabled by default; `--tls-insecure` / `TRUENAS_TLS_INSECURE` explicitly opts out (useful for self-signed NAS certificates)
- Authentication via API key (not username/password)
- API call timeout: 30 seconds

## Testing

Tests use the `Caller` interface for dependency injection — no real TrueNAS server is needed.

### Test Infrastructure (`server/mock_test.go`)

- **`mockCaller`** — implements `truenas.Caller` with a `CallFunc` field for injecting per-test responses
- **`callTool()`** — spins up a full MCP server + client via the SDK's `InMemoryTransport`, then calls a tool by name. This tests the complete path: tool registration → argument parsing → API call → response formatting
- **`listTools()` / `listToolDefs()`** — spin up the same in-memory server + client and return the registered tool names, or the full `*mcp.Tool` definitions (with annotations) as a client receives them
- **`resultText()`** — extracts the text content from a `CallToolResult`

### Test Organization

Each `tools_*.go` file has corresponding `tools_*_test.go` coverage for read and write tools, plus report/update coverage such as `tools_reports_test.go` and `tools_app_update_report_test.go`. `helpers_test.go` covers the schema/result helpers, and `params_test.go` covers the typed parameter accessors. `server_test.go` tests `New()` for correct read-only vs read-write tool registration. `annotations_test.go` checks every tool's annotations in both registration modes and pins each tool's classification to the `wantToolHints` table. `cmd/serve_test.go` tests environment variable handling and command validation (e.g., missing host/API key errors).

## CI

GitHub Actions workflow `.github/workflows/ci.yml` (named `CI`) runs on push to `main`, on pull requests, and on `merge_group`. Top-level `permissions: {}`; each job grants only `contents: read`. All actions are pinned to commit SHAs. Jobs:

| Job | What it does |
|-----|-------------|
| `lint` | Installs the `golangci-lint` pinned in `mise.toml`/`mise.lock` via `jdx/mise-action`, then runs `make lint` (the pin guard `make lint-version-check` — exact pin, and the linter binary must be built with a Go on `go.mod`'s language line (`major.minor`) or newer, failing closed on malformed or unverifiable build metadata — then `golangci-lint run`) |
| `verify` | Installs the pinned `node` and `golangci-lint` via `jdx/mise-action`, runs `make verify` (`go mod tidy -diff`, `go vet`, `scripts/check-gofmt.sh` (fails on a gofmt error or an empty file list) and `scripts/check-gofmt_test.sh`, the pinned `golangci-lint`, `node scripts/check-template.mjs` and `node --test test/*.test.mjs`, then the unit tests), then `scripts/check-corrections.mjs --base <PR base>` (checkout with `fetch-depth: 0`), the same command as the first line of the `ci` recipe |
| `test` | `make test` (`-race -count=1`) |
| `build` | `make build` matrix: linux/amd64, linux/arm64, darwin/arm64, windows/amd64 |
| `release-config` | `goreleaser check` with the Pro distribution; fails on trusted runs if `GORELEASER_KEY` is missing, warns on fork PRs |

Go version is read from `go.mod` via `go-version-file`. The other tool pins are `golangci-lint` and `node` in `mise.toml`/`mise.lock`; the Makefile reads the lint pin so `make lint` and CI cannot drift, and `mise install` installs the pinned Node, while `make verify-template` accepts any Node.js 22 or later.

`test/workflows.test.mjs` (run by `node --test test/*.test.mjs` in job `verify`) scans every workflow in `.github/workflows/`: `permissions: {}` at the top, a `permissions:` key on each job, and each external `uses:` pinned to a 40-character SHA with a trailing comment (`# vX.Y.Z` for an action) ([org ADR-0021](../org-adrs.md)). A syntax the scan does not parse, such as a quoted or flow-style `uses` key, fails the test.

`test/first-contact.test.mjs` (same run) copies `scripts/first-contact.sh`
into a temporary clone path with spaces and executes only its planning mode
with a stubbed `make`. It parses the emitted client JSON and compares the
command with the build output read from the Makefile, checks the TLS option,
and asserts that a dummy API key is absent from stdout and stderr. It runs no
build, Server or Appliance call. See the [first-contact guide](../first-contact.md).

`test/install-docs.test.mjs` (same run) scans the fenced code blocks of `README.md` and every page in `site/content/`: each `install` needs a `mkdir -p DIR` or `install -d DIR` for its destination directory earlier in the same block, because `install` does not create the directory. Every line that holds the word `install` or `mkdir` outside a comment (a whole-line comment, or a trailing ` # ...` with no quote before it), except a package manager's `TOOL install` (`make`, `apt`, `dnf`, `go` and the like), must be 1 simple command in a small grammar (unquoted words, `sudo` with no option as the only prefix, `-m MODE`, `-d`, `-p`, a trailing comment; no quotes, separators or substitutions), and any other such line fails. It reports how many commands it checked and fails when it finds none.

## Release Pipeline

Modeled on `frostyard/updex`. Three pieces:

- **`Makefile`** — `make bump` runs build/test/fmt/lint, requires a clean tree, tags `$(svu next)` (semver derived from Conventional Commit messages since the last tag) and pushes the tag. `make snapshot` builds into `dist/` without publishing; `make release-check` validates the config. Both need `goreleaser-pro` on PATH.
- **`.goreleaser.yaml`** — GoReleaser Pro (`pro: true`). Builds `CGO_ENABLED=0 -trimpath` binaries for linux/darwin/windows × amd64/arm64 with `-X truenas-mcp/version.*` ldflags. `before` hooks run `go mod tidy`, `scripts/completions.sh` (bash/zsh/fish via fang's `completion` command) and `scripts/manpages.sh` (fang's `man` command, gzipped). Produces tar.gz (zip on Windows) archives, `checksums.txt`, and deb/rpm/apk packages that install the binary, completions, and man page. Changelog is grouped by conventional-commit prefix. `nightly` publishes a single rolling `dev` pre-release (`{{ incmajor .Version }}-dev`).
- **Workflows** — `release.yml` (`goreleaser`) runs on any tag push: GoReleaser Pro release, then `actions/attest-build-provenance` signs `checksums.txt` and every archive/package. `snapshot.yml` runs on `workflow_run` after a successful `CI` on `main` and does `goreleaser release --nightly --clean`; a `concurrency` group cancels stale nightlies. Both need the `GORELEASER_KEY` repository secret. Both workflows set `permissions: {}` at the top; the `goreleaser` job grants `contents: write`, `id-token: write` and `attestations: write`, and the `snapshot` job grants only `contents: write`.

Generated directories `build/`, `dist/`, `completions/`, `manpages/` are gitignored. `scripts/first-contact.sh` prints the absolute clone path to `build/truenas-mcp` in both its command shape and its generated MCP client JSON; `--run-server` executes that same binary.

## Documentation Site

User documentation is a ProperDocs + MaterialX site in `site/`, from frostyard/core's `frostyard-docs-site` skill ([org ADR-0070](../org-adrs.md)). `docs/` stays the maintainer tree; the site holds install, first connection, concepts, guides and reference for users, and its facts come from this tree and the code.

- `site/properdocs.yml` — site name, `site_url` `https://bketelsen.github.io/truenas-mcp/`, navigation, the MaterialX theme with `font: false`, and the Markdown extensions. `docs_dir: content`, `site_dir: dist`; `site/dist/` is gitignored.
- `site/content/` — the pages, `stylesheets/frostyard.css` (a copy of the skill's Frostyard palette) and `assets/logo.svg`.
- `site/requirements.in` names `mkdocs-materialx`; `site/requirements.txt` is its hash-locked closure from `uv pip compile --universal --generate-hashes site/requirements.in -o site/requirements.txt`. Never edit the lock by hand.
- `make site` installs the lock into `build/site-venv` with `pip install --require-hashes` and runs `properdocs build --strict`, so a broken relative link or anchor fails. `make site-serve` previews it at `http://127.0.0.1:8000/truenas-mcp/`. `make ci` does not build the site.
- `.github/workflows/site.yml` (named `Site`) runs `make site` on a pull request that touches `site/**`, the `Makefile` or itself, and on `main` it uploads `site/dist` and deploys it with `actions/deploy-pages`. Actions are SHA-pinned, `permissions: {}` at the top, `contents: read` for the build job and `pages: write` plus `id-token: write` only for the deploy job. The repository's Pages source must be GitHub Actions.

A change to user-visible behavior (a tool, a flag, a variable) updates the matching page in `site/content/` in the same pull request, beside [specs/tools.md](../specs/tools.md), and the README when its short summary no longer holds.

## MCP Tools Reference

See [specs/tools.md](../specs/tools.md) for the complete tool catalog with parameters.

See [specs/api-audit.md](../specs/api-audit.md) for the audit of every middleware method against TrueNAS 27.0, with the method table and the fallbacks.

## Build & Run

```bash
mise install      # pinned golangci-lint and node
make              # fmt + vet + build -> build/truenas-mcp
make run          # build and run `serve`
make test         # run tests with race detector
make lint         # pinned golangci-lint (refuses a mismatched version)
make verify       # static checks, template checks + tests (credential-free gate)
make verify-template  # template gate alone (needs Node.js 22 or later)
make test-scripts # run the gofmt check self-test
make ci           # verify + race tests + cross-builds (+ corrections against BASE)
make site         # docs site, strict build into site/dist (needs Python 3)
make site-serve   # preview the docs site at http://127.0.0.1:8000/truenas-mcp/
make help         # list all targets
```

Binary name: `truenas-mcp`, built into `build/`. Version comes from `git describe --tags` at build time (`dev` for plain `go build`); there is no version constant to bump. Tags are created by `make bump`.

## References

- Rationale: [ADR-0004 — Read-only by default](../adr/0004-read-only-by-default.md),
  [ADR-0005 — Use the official MCP Go SDK](../adr/0005-use-the-official-mcp-go-sdk.md),
  [ADR-0006 — Use the official TrueNAS WebSocket client](../adr/0006-use-the-official-truenas-websocket-client.md)
- Contracts: [specs/tools.md](../specs/tools.md) (every tool, its parameters and
  its annotations), [specs/api-audit.md](../specs/api-audit.md) (every middleware
  method the server calls)
- Terms: [glossary.md](glossary.md) (Server, Appliance, Tool, Report, Pool,
  Dataset, Snapshot, Share, App, Alert, Job)
- Docs index: [docs/README.md](../README.md)
- Org-wide decisions binding this repository: [docs/org-adrs.md](../org-adrs.md)
