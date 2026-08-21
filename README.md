<p align="center">
  <img src="assets/herdmesh-mark.svg" alt="Herdmesh" width="560">
</p>

<p align="center"><strong>Orchestrate the herd. Keep the context.</strong></p>

<p align="center">
  Visible, lifecycle-safe Pi subagents powered by Herdr.
</p>

---

Herdmesh is a [Pi](https://pi.dev) extension that runs delegated work in visible Herdr panes. Workers get isolated context, the parent gets compact results, and no hidden process is left behind.

## Principles

- **Ephemeral first** — every worker closes after reporting by default. Persistence must be explicitly requested with `persistent: true`.
- **Visible execution** — each worker runs in its own Herdr tab or split.
- **Owned lifecycle** — only the spawning Pi process monitors and closes a worker.
- **Compact handoffs** — automatic completions use a ≤1200-character summary while full reports remain available in structured details and `herd_result`.
- **Correlated operations** — asynchronous spawn, idle-send, and resume work carries a stable operation ID through completion.
- **Recoverable state** — monitoring resumes after reloads from an atomic project registry.

## Requirements

- Pi coding agent
- Herdr 0.8+
- Node.js 20+

## Install

From a local checkout:

```bash
pi install /absolute/path/to/pi-herdmesh
```

Or try it without installing:

```bash
pi -e ./index.ts
```

Git and npm installation can use Pi's standard package sources once the repository or package is published.

## Tools

| Tool | Purpose |
| --- | --- |
| `herd_spawn` | Start one or more asynchronous ephemeral workers |
| `herd_manage` | Lazily activate optional lifecycle/diagnostic controls |
| `herd_report` | Submit a worker's structured terminal report |
| `herd_send` | Send without waiting |
| `herd_ask` | Ask an idle worker and wait for its turn |
| `herd_wait` | Wait for a terminal result without interrupting |
| `herd_result` | Read a persisted terminal result without changing delivery |
| `herd_peek` | Read-only managed/live state, timing, persisted result, and output tail |
| `herd_list` | Reconcile managed and live state |
| `herd_resume` | Give a persistent or blocked worker more work |
| `herd_interrupt` | Interrupt the active turn |
| `herd_close` | Exit, close, and unregister a worker |

Herdmesh also bundles the protocol-compatible pi-intercom 0.10.1 extension for direct local session messaging (`intercom`, `/intercom`, and Alt+M). Its broker, client, UI, config, extension channel API, and skill are vendored under [`intercom/`](intercom/README.md); existing `~/.pi/agent/intercom` configuration and broker protocol remain compatible. Spawned workers are given a Pi session name matching their Herdr name, so peers can discover them with `intercom({ action: "list" })` and communicate directly with `send`/`ask` instead of using the parent as a relay. Every participating Pi process must load this package and have Intercom enabled; a parent launched only with `pi -e ./index.ts` does not automatically pass that CLI flag to child processes. Internal callers that do not load the interactive extension may use `intercom/transient.ts` for a short-lived send or roster lookup.

Examples:

```json
{ "target": "worker-name", "lines": 20 }
```

Use `herd_wait` with `operationId` and an optional `timeoutMs` when completion is required. Per attendere più worker nello stesso turno, passa `operationIds` o `targets`: il tool ritorna solo quando tutti hanno un risultato terminale (oppure va in timeout senza interromperli). `herd_result` legge un risultato già salvato e `herd_peek` mostra i diagnostici live.

`herd_spawn` accetta `wait: true` per associare l'attesa al turno di spawn, senza dover lanciare un secondo tool. Per creare più worker con una sola chiamata, usa `workers`, così ogni elemento può avere proprietà indipendenti (`persistent`, `agent`/profilo, `context`, `timeoutMs`, `cwd`, ecc.): `{"workers":[{"task":"analizza API","name":"api","persistent":true,"context":"fork"},{"task":"scrivi test","name":"tests","persistent":false,"agent":"test-profile"}]}`. `tasks` resta una scorciatoia quando le proprietà sono condivise. L'attesa è opt-in, attende indefinitamente per default e riporta progresso (`n/m completati`); `timeoutMs` è solo un limite esplicito di sicurezza.

### API notes

- **Results and diagnostics:** completion messages, `herd_wait`, and the default `herd_result` are compact. Pass `full: true` to `herd_result` for the persisted full record; `herd_peek` is read-only and only includes persisted results or live output when explicitly requested with `includeResult`/`includeTail`.
- **Batches:** use `tasks` or per-worker `workers`; `maxConcurrency` (default `4`) limits startup parallelism. `failureMode` is `rollback` (default, close successes) or `keep-successful`. With `peerGroup: true`, startup waits for every worker's Intercom session; `readinessTimeoutMs` bounds that barrier.
- **Deadlines and context:** `timeoutMs` is the worker operation deadline, while `waitTimeoutMs` limits the parent’s optional inline wait. `context: "handoff"` injects only the supplied `handoff` summary and `contextFiles` paths (unlike `fresh` or `fork`).
- **Notifications and tools:** `notify` accepts `always`, `if-not-waited` (default), `blockers-only`, or `never`. Parent sessions initially keep only the common orchestration path active; call `herd_manage` to add optional diagnostics and controls. Workers retain `herd_report` and `herd_send` but have orchestrator-only herd tools disabled by default; set `allowNestedHerd: true` to retain them. The optional `args` array can further reduce their toolset.
- **Worker reports:** managed workers should call `herd_report` with structured `outcome` (`completed`, `blocked`, `failed`, or `interrupted`) and optional `files`, `checks`, `risks`, and `summary`. If no structured report is submitted, terminal text is parsed as a fallback.

La TUI mostra ogni agente in un riquadro, stato, modalità e timer trascorso; usa la vista espansa per ruolo, pane e task. I timer sono informativi e il timeout di attesa è distinto dal deadline del worker. Automatic completion messages are compact, while expanded details and `herd_result` retain the full report.

To retain a worker, the caller must explicitly pass:

```json
{ "persistent": true }
```

Persistence means the pane and session remain reusable after the current operation and transition to `idle`; it does not mean the model remains blocked waiting for messages. Use `herd_resume` to start a new correlated turn. Omit `agent` to use normal Pi model/settings; `agent` must be the exact name of an existing project profile, and there is no implicit `default` profile.

## Agent profiles

The optional `agent` parameter selects a profile. Profiles must be project-local Markdown files in one of these directories:

```text
.pi/agents/<name>.md
.agents/agents/<name>.md
```

Herdmesh searches upward from the worker directory and uses the nearest profile root. Both directories may coexist; `.pi/agents` wins when both define the same name. Profiles outside these directories are not loaded.

```markdown
---
model: provider/model
thinking: low
---
You are a focused code reviewer. Return only actionable findings.
```

`model` and `thinking` are optional. The Markdown body becomes the worker role prompt. Profile files are limited to 16 KB to keep worker context lean.

Runtime state is stored in `.pi/runtime/herdr-agents.json` and should not be committed.

## Development

```bash
npm install
npm test
npm run typecheck
npm run check:load
```

`npm test` includes a model-free lifecycle harness covering completion, blocking, interruption, close races, recovery, startup failure, and ephemeral cleanup.

Contributions are welcome—see [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Pi extensions execute with the user's permissions. Review the source before installation and report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
