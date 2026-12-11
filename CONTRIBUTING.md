# Contributing to Herdmesh

Thanks for helping improve Herdmesh. Keep changes focused, observable, and compatible with Pi, Herdr, and the bundled Intercom package.

## Setup

Use Node.js 22.19.0 or newer. `npm ci` installs the locked Pi SDK for development. You only need a running Herdr and a configured Pi model to try real workers.

```bash
npm ci
```

Do not commit runtime state from `.pi/runtime/` or generated package archives.

## Isolated checks

Run the smallest relevant check while iterating, then run the full checks before opening a pull request:

| Check | Scope |
| --- | --- |
| `npm run typecheck` | TypeScript typecheck (`tsc --noEmit`) |
| `npm test` | Root model-free tests, lifecycle tests, and the bundled Intercom test suite |
| `npm run test:intercom` | Intercom subsystem tests only (`node intercom/test-runner.mjs`) |
| `npm run check:load` | Load Herdmesh and Intercom through Pi and check tool registration |
| `npm run check:pack` | Inspect the npm archive contents with `npm pack --dry-run` |
| `npm run check` | Typecheck, all tests, and extension loading |

For lifecycle changes, cover normal completion, blocker, interruption, reload, persistent resume, failed startup, close races, and ephemeral cleanup as applicable. Verify that a terminal `blocked`, `failed`, or `interrupted` outcome is not overwritten by a transient Herdr `idle`/`done` state. For context and serialization changes, test UTF-8 boundaries, truncation markers, pagination, and rejection before child launch.

For Intercom changes, cover direct `send`, blocking `ask`, explicit `replyTo` with concurrent asks, pending-ask fallback, delivery state, and `cancel` ownership/state semantics. Keep the tests in the root package compatible with the bundled layout.

## Coverage expectations

Run `npm run test:coverage` to measure the model-free suite with c8. The check requires 75% lines, statements, and branches, and 80% functions across its configured scope. Add focused regression tests for behavior changes; a passing aggregate threshold does not cover every changed branch.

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

The [release workflow](.github/workflows/release.yml) starts when a GitHub Release is published. It verifies that the tag matches `v<package.json version>`, runs the checks, and publishes to npm with provenance using the configured `NPM_TOKEN`. Pushing a tag alone does not publish to npm.

Before publishing a release:

- [ ] Update the package version and document any Intercom compatibility changes.
- [ ] Run `npm run check` and `npm run check:pack` from a clean checkout.
- [ ] Inspect the dry-run archive: source needed at runtime, `skills/`, `intercom/`, artwork, and required legal/readme files are included; tests and runtime state are excluded.
- [ ] Verify local documentation links and image paths, including `README.md`, `intercom/README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE`, and the artwork under `assets/`.
- [ ] Check that install instructions match the package name and release channel; test installation from the generated archive when practical.
- [ ] Review the changelog/release notes for lifecycle, API, compatibility, and known limitation changes without claiming unsupported guarantees.
- [ ] Publish the GitHub Release only after the archive and extension-load check pass.
