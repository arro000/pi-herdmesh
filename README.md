<div align="center">
  <img src="assets/herdmesh-mark.svg" alt="Herdmesh" width="560">

  <p><strong>Delegate work to visible Pi agents in Herdr and message local Pi sessions.</strong></p>

  [![Node.js 22.19+](https://img.shields.io/badge/Node.js-22.19%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](#requirements)
  [![CI](https://github.com/arro000/pi-herdmesh/actions/workflows/ci.yml/badge.svg)](https://github.com/arro000/pi-herdmesh/actions/workflows/ci.yml)
  [![MIT License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)
</div>

## Why Herdmesh?

When you delegate a task, you want to see what the worker is doing and find its result even after the pane closes. Herdmesh gives each worker a visible [Herdr](https://herdr.dev/) pane while the parent [Pi](https://pi.dev/) session tracks the operation, records the outcome, and handles cleanup.

## Highlights

- **Visible workers:** follow work in Herdr splits or tabs. Panes close after the worker finishes by default; opt into persistence to reuse one.
- **Explicit context:** start fresh, hand over a short summary and selected paths, or fork the current branch within a size budget.
- **Batch delegation:** start several workers with bounded concurrency and choose whether to roll back or keep successful launches if startup fails.
- **Durable results:** read the recorded outcome by operation ID and paginate long reports without replaying them into the model context.
- **Local messaging:** use the bundled [Intercom](intercom/README.md) to contact specific Pi sessions from `/intercom`, `Alt+M`, or the `intercom` tool.

## How It Works

1. Open a Pi session inside Herdr and ask: “Start one temporary worker to review `CONTRIBUTING.md` for unclear setup steps. Use fresh context, don't edit any files, and wait for its report.”
2. Pi uses `herd_spawn` to open a pane and returns an operation ID. The worker reports its outcome before the temporary pane closes.
3. Use `herd_result` with that ID to read the saved result. If you started the worker without waiting, use `herd_wait` to wait without interrupting it.

See the [examples](examples/README.md) for copyable tool calls, or the [Herdmesh skill](skills/herdmesh/SKILL.md) for tool options, profiles, and limits.

## Requirements

- Node.js **22.19.0 or newer** and [Pi](https://pi.dev/) **1.9.1 or newer** for this checkout.
- [Herdr](https://github.com/herdrdev/herdr) **0.8 or newer**, running locally for worker panes. Direct Intercom messaging between already-running Pi sessions does not require Herdr.
- Git and npm to install from a checkout. You'll need a model configured in Pi to run agent tasks, but not to run the local checks below.

## Installation

Install from a local checkout; Herdmesh is not currently published on npm.

```bash
git clone https://github.com/arro000/pi-herdmesh.git
cd pi-herdmesh
npm ci
pi install "$PWD"
```

Restart Pi, then open a session inside Herdr. To try the extension in a single session without installing it, run `pi -e ./index.ts` from the checkout. That flag does not carry over to child processes; install the package for workflows that need workers to load Herdmesh and Intercom as well.

## Develop From Source

Pi loads the TypeScript sources directly; there is no separate build artifact. From the repository root:

```bash
npm ci
npm run check
npm run check:pack
```

`check` runs typechecking, the model-free tests, and a load check through Pi's extension loader. `check:pack` previews the npm archive without publishing. See [Contributing](CONTRIBUTING.md) for focused checks, coverage, and the release process.

## Privacy And Safety

- Workers run with your permissions, not inside a sandbox. Review the project and any agent profiles before starting a worker. Configured model providers and tools may send data outside the machine.
- Task records and reports are written under `.pi/runtime/`. Intercom routes messages over local IPC and can store inbound messages in Pi session history. By default, an inbound message can start a turn; see [Intercom configuration](intercom/README.md#config) to restrict that behavior.
- `waitTimeoutMs` only stops the parent from waiting; `timeoutMs` limits the worker. Use the operation ID to check a worker after a wait timeout.
- Before upgrading, settle or close managed workers, then restart all participating Pi sessions so they use the same code and runtime schema.

## Project Structure

```text
index.ts       Registers Herdmesh and Intercom with Pi
herdmesh/      Worker lifecycle, Herdr integration, and durable results
intercom/      Local broker, session messaging, and terminal UI
skills/        Herdmesh skill
examples/      Tool-call walkthroughs
scripts/       Pi extension load check
assets/        Project artwork
```

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. For usage and bug reports, use [GitHub Issues](https://github.com/arro000/pi-herdmesh/issues). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

Herdmesh is available under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for Intercom's attribution.
