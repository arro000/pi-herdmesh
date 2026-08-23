# Contributing to Herdmesh

Thanks for helping improve Herdmesh. Keep changes focused, observable, and compatible with Pi, Herdr, and the bundled Intercom package.

## Setup

Requirements are Node.js 20+, Pi coding agent, and Herdr 0.8+.

```bash
npm install
```

Do not commit runtime state from `.pi/runtime/` or generated package archives.

## Isolated checks

Run the smallest relevant check while iterating, then run the full checks before opening a pull request:

| Check | Scope |
| --- | --- |
| `npm run typecheck` | TypeScript typecheck (`tsc --noEmit`) |
| `npm test` | Root model-free tests, lifecycle tests, and the bundled Intercom test suite |
| `npm run test:intercom` | Intercom subsystem tests only (`node intercom/test-runner.mjs`) |
| `npm run check:load` | Load the extension through Pi |
| `npm run check:pack` | Inspect the npm archive contents with `npm pack --dry-run` |
| `npm run check` | Typecheck, all tests, and extension loading |

For lifecycle changes, cover normal completion, blocker, interruption, reload, persistent resume, failed startup, close races, and ephemeral cleanup as applicable. Verify that a terminal `blocked`, `failed`, or `interrupted` outcome is not overwritten by a transient Herdr `idle`/`done` state. For context and serialization changes, test UTF-8 boundaries, truncation markers, pagination, and rejection before child launch.

For Intercom changes, cover direct `send`, blocking `ask`, explicit `replyTo` with concurrent asks, pending-ask fallback, delivery state, and `cancel` ownership/state semantics. Preserve the standalone package tests as well as the root package's bundled layout.

## Coverage expectations

There is no repository-wide coverage threshold or dedicated coverage script. Every behavior change must have a focused regression test; do not treat a passing typecheck as coverage. When measuring locally, use the Node test runner with the coverage tool used by your CI or environment (for example, `npx c8 npm test`) and review changed modules for untested branches. If a change intentionally leaves a branch untested, explain why in the pull request.

## Pull requests

1. Describe the user-visible behavior and compatibility impact.
2. Include focused tests for every new or changed behavior.
3. Preserve ephemeral-by-default lifecycle semantics; persistence must remain explicit.
4. Keep model-visible descriptions, prompts, handoffs, and reports bounded.
5. Run isolated checks while developing and `npm run check` plus `npm run check:pack` before requesting review.
6. Keep commits focused and do not include unrelated generated files or runtime state.

## Maintainer boundaries

- `herdmesh/config.ts`: limits, tool schemas, and shared validation helpers.
- `herdmesh/runtime.ts`: Herdr adapters and process-level helpers.
- `herdmesh/rendering.ts`: TUI rendering for tools and notifications.
- `herdmesh/output-bounds.ts`: UTF-8 byte limits, serialization, and compact peer identities.
- `herdmesh/agent-state.ts`: normalization of live Herdr states and reconciliation with terminal operation/report outcomes.
- `herdmesh/lifecycle.ts`: operation/report parsing and terminal transitions.
- `herdmesh/result-store.ts` and `herdmesh/registry.ts`: durable results/delivery and registry locking/recovery.
- `herdmesh/extension.ts`: tool schemas, orchestration, context preflight, and presentation.
- `herdmesh/herdr.ts`: Herdr process integration.
- `intercom/core.ts`: typed facade over session-owned runtime state; extracted subsystems receive it explicitly.
- `intercom/tools-intercom.ts`: `intercom`/`contact_supervisor` tool definitions, target resolution, delivery-detail projection.
- `intercom/inbound.ts`: inbound message pipeline (dedupe, receipts, controls, trigger/steer decision).
- `intercom/broker/mailbox.ts`: durable-identity mailbox for offline named sessions.
- `intercom/broker/extension-bus.ts`: extension-bus routing, owner election, state-commit delegation.
- `intercom/`: bundled direct-session messaging subsystem; it has no package manifest of its own and releases with pi-herdmesh.

Fork context has a fixed preflight budget (49,152 serialized bytes and an approximately 12,000-token estimate). Rejections must retain measured values, failed checks, limits, and the recommendation to use a concise `context: "handoff"`; do not replace these with opaque errors.

## Release checklist

Before publishing a release:

- [ ] Update the root version and confirm the standalone bundled Intercom version/compatibility statement is intentional.
- [ ] Run `npm run check` and `npm run check:pack` from a clean checkout.
- [ ] Inspect the dry-run archive: source needed at runtime, `skills/`, `intercom/`, artwork, and required legal/readme files are included; tests and runtime state are excluded.
- [ ] Verify local documentation links and image paths, including `README.md`, `intercom/README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE`, and the artwork under `assets/`.
- [ ] Check that install instructions match the package name and release channel; test installation from the generated archive when practical.
- [ ] Review the changelog/release notes for lifecycle, API, compatibility, and known limitation changes without claiming unsupported guarantees.
- [ ] Tag and publish only after the archive and extension-load check pass; record the published version and archive checksum in the release record.
