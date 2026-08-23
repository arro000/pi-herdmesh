<p align="center">
  <img src="assets/herdmesh-mark.svg" alt="Herdmesh" width="560">
</p>

<p align="center"><strong>Visible, lifecycle-safe Pi workers orchestrated through Herdr.</strong></p>

Herdmesh is a [Pi](https://pi.dev) extension for delegating work to visible Herdr panes. Workers receive isolated context; the spawning session owns monitoring, results, and cleanup.

**Artwork:** [cover/mark](assets/herdmesh-mark.svg) · [icon](assets/herdmesh-icon.svg)

## Quick start

Requirements: Pi coding agent, Herdr 0.8+, and Node.js 20+.

From a checkout:

```bash
npm install
pi install /absolute/path/to/pi-herdmesh
```

For a temporary checkout without installing:

```bash
pi -e ./index.ts
```

After installing, restart Pi. The extension registers the `herd_*` tools and the bundled `herdmesh` skill. The package also contains the protocol-compatible pi-intercom extension; see [`intercom/README.md`](intercom/README.md).

For a published release, install the published package and pin a version when reproducibility matters:

```bash
pi install npm:pi-herdmesh@0.3.0
```

Replace `0.3.0` with the release you have selected. Use `npm pack --dry-run` before publishing to verify the archive; see [CONTRIBUTING.md](CONTRIBUTING.md#release-checklist).

## End-to-end example

Ask Pi to make one ephemeral worker, wait for its terminal result, and inspect the durable report:

```typescript
herd_spawn({
  name: "api-review",
  task: "Review the API error handling. Report findings and do not edit files.",
  context: "fresh",
  wait: true
})
// The result includes the complete operationId and a compact summary.

herd_wait({ operationId: "<operation-id>" })
herd_result({ operationId: "<operation-id>" })
```

`herd_spawn` is asynchronous by default and workers are **ephemeral by default**. Pass `persistent: true` when a pane/session must remain reusable, then use `herd_resume` for a new correlated turn. For multiple workers, use `workers` when their properties differ, or `tasks` when they share options; `wait: true` is opt-in. `herd_wait` accepts `operationIds` or `targets` to wait for a batch without interrupting it; `herd_result` accepts the same array selectors for compact aggregate results.

## Examples

Copy-paste tool-call walkthroughs are indexed in [`examples/README.md`](examples/README.md): planner/worker handoffs, peer-group batches, persistent resume, timeout recovery, nested orchestration, and result pagination.

## Guarantees and limitations

### Production guarantees

- **Owned lifecycle:** only the spawning Pi process monitors and closes its workers. A current terminal report (`completed`, `blocked`, `failed`, or `interrupted`) remains authoritative if Herdr briefly reports `idle` or `done`.
- **Visible execution:** each worker runs in a Herdr tab or split; ephemeral workers close after settlement unless persistence was explicitly requested.
- **Correlated results:** operation IDs are complete UUIDs and remain the selector for `herd_wait`, `herd_result`, and `herd_peek`. Durable result fields are paginated rather than replayed wholesale into model context.
- **Bounded context:** model-visible tool output and rendered prompts are bounded by UTF-8 byte budgets. `full: true` is still a bounded projection; use `herd_result` field pagination for durable data.
- **Recoverable state:** runtime files are written atomically so monitoring can reconcile after a reload. Registry (`herdr-agents.json`) and terminal results (`herdr-results.json`) use a `{"schemaVersion": 1, ...}` envelope; 0.2.x bare arrays and legacy result envelopes remain readable and are upgraded on the next write (or via the exported migration helpers). Before upgrading/replacing legacy or corrupt data, a `.bak` copy is retained. Unknown future schema versions are read-only and never overwritten.
- **Fork preflight:** inherited branches are rejected before launch when they exceed 49,152 serialized UTF-8 bytes or an estimated 12,000 tokens; use a concise `context: "handoff"` instead.

### Limitations and responsibility

- Herdmesh requires a running Herdr installation and local Pi sessions; it does not provide remote workers.
- Bounds protect the orchestrator context, not a worker's task or its external tools. Keep prompts, handoffs, and requested files scoped.
- `timeoutMs` is a worker deadline; `waitTimeoutMs` only limits the parent's wait. A wait timeout does not interrupt the worker.
- `herd_list` and `herd_peek` expose live pane state, while `herd_result` exposes the semantic terminal operation record.
- Intercom is same-machine local IPC. Every participating Pi process must load this package and have Intercom enabled; launching only with `pi -e ./index.ts` does not automatically pass a CLI extension flag to child processes. Intercom limitations and cancellation semantics are documented in [`intercom/README.md`](intercom/README.md).
- Package upgrades are process boundaries: close or settle managed workers and restart all participating Pi sessions after updating. Do not mix already-running old extension code with newly launched workers from a newer checkout while runtime schema files are being migrated.

## Tools

| Tool | Use |
| --- | --- |
| `herd_spawn` | Start one or more workers (ephemeral unless `persistent: true`) |
| `herd_wait` | Wait for terminal results without interrupting workers |
| `herd_ask` | Ask an idle managed worker and wait for its reply |
| `herd_result` | Read persisted results; use `field` pagination for complete data |
| `herd_peek` / `herd_list` | Inspect live state and diagnostics |
| `herd_resume` | Start another correlated turn for a persistent or blocked worker |
| `herd_send` | Steer active work without waiting; use for blockers, not routine peer relay |
| `herd_report` | Submit a structured worker report |
| `herd_interrupt` / `herd_close` | Interrupt or close managed work |
| `herd_manage` | Lazily enable optional lifecycle and diagnostic controls |
| `herd_diagnostics` | Read-only bounded aggregate health snapshot (JSON or text) |

Workers retain `herd_report` and `herd_send`; orchestrator-only tools are disabled in workers by default. Set `allowNestedHerd: true` only when nested orchestration is intentional. Use an exact project-local profile name from `.pi/agents/<name>.md` or `.agents/agents/<name>.md`; there is no implicit `default` profile.

For batches, `maxConcurrency` defaults to 4, `failureMode` defaults to `rollback`, and `peerGroup: true` waits for each newly launched worker's Intercom identity before task delivery (maximum 32 workers). `notify` supports `always`, `if-not-waited`, `blockers-only` (default), and `never`.

### Reports, profiles, and durable fields

A managed worker should submit `herd_report` with an `outcome` of `completed`, `blocked`, `failed`, or `interrupted`, plus optional `files`, `checks`, `risks`, and `summary`. If no structured report is submitted, terminal text is used as a fallback. `herd_result` supports singular selectors (`operationId` or `target`) and array selectors (`operationIds` or `targets`); `field` pagination is for one result only and cannot be combined with `full` or array selectors. For example:

```typescript
herd_result({
  operationId: "<operation-id>",
  field: "record",
  offset: 0,
  limitBytes: 8192
})
```

The page response includes `nextOffset` when more UTF-8 bytes remain. Profiles are project-local Markdown files in `.pi/agents/<name>.md` or `.agents/agents/<name>.md`; the nearest root is used and `.pi/agents` wins on a name collision. `agent` must be an exact profile name. Runtime state is stored under `.pi/runtime/` and should not be committed.

## Troubleshooting

- **No tools after installation:** restart Pi and verify the extension with `npm run check:load` (or run `pi -e ./index.ts --list-models` from the checkout).
- **After an upgrade:** settle/close workers first, then restart every participating Pi session so parent and workers use the same extension and runtime schema version.
- **Worker is not visible:** verify Herdr 0.8+ is installed and that the requested `cwd` exists. Use `herd_peek` or `herd_list` for live diagnostics.
- **A wait timed out:** the worker is not interrupted. Reuse the complete `operationId` with `herd_peek` or `herd_result`; pass `timeoutMs` only when an explicit wait deadline is needed.
- **A result appears idle/done unexpectedly:** inspect `herd_result`; semantic `blocked`, `failed`, or `interrupted` outcomes take precedence over a transient pane state.
- **Fork rejected before launch:** shorten the task/profile or switch to `context: "handoff"` with a concise summary and `contextFiles`.
- **Intercom peer missing:** in both sessions run `intercom({ action: "status" })`; confirm the extension is loaded, `enabled` is not false, and both sessions use the same machine. Use stable session IDs when names are ambiguous.

## Development

Canonical checks:

```bash
npm install
npm run check
npm run test:coverage
npm run check:pack
```

`npm run check` runs typechecking, deterministic fuzz/short-soak coverage, the model-free lifecycle and Intercom suites, and extension loading. `npm run test:coverage` enforces the release thresholds. For longer stress runs, set `HERDMESH_SOAK_ITERATIONS` or `INTERCOM_SOAK_ITERATIONS` before running the corresponding soak test. `npm run check:pack` inspects package contents without publishing. Focused checks are listed in [CONTRIBUTING.md](CONTRIBUTING.md#isolated-checks).

## Security and license

Pi extensions execute with the user's permissions. Review source before installation and report vulnerabilities as described in [SECURITY.md](SECURITY.md). Herdmesh is available under the [MIT license](LICENSE).
