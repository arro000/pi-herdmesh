# Changelog

All notable changes to Herdmesh after the `v0.2.0` release are documented here.

## [Unreleased]

- Update to Pi 1.9.1 and refresh the locked dependencies and CI actions. The minimum Node.js version is now 22.19.0.
- Check the bundled entry point and tool registration through Pi's extension loader without a model or Herdr.
- Document checkout installation and separate local messaging from Herdr worker requirements.

## [0.3.0] - 2026-08-23

This release consolidates the post-`v0.2.0` orchestration, lifecycle, safety,
and bundled Intercom work into a production-ready release candidate.

### Added

- Batch orchestration through shared `tasks` or per-worker `workers` options,
  bounded startup concurrency, and explicit `rollback` or `keep-successful`
  failure handling.
- `peerGroup` readiness barriers that wait for every worker's Intercom identity
  and inject a bounded peer roster before task delivery.
- Explicit `fresh`, `fork`, and curated `handoff` context modes. Fork context
  now performs a serialized-size and token-count preflight before launch.
- Complete correlated operation IDs for spawn, wait, send, and resume flows,
  including array selectors for waiting on and reading batch results.
- Structured worker reports with semantic `completed`, `blocked`, `failed`, and
  `interrupted` outcomes.

### Changed

- Preserve ephemeral-first lifecycle semantics: workers close after settlement
  by default, while `persistent: true` keeps a pane reusable for `herd_resume`.
  Terminal reports remain authoritative across transient Herdr `idle`/`done`
  state races, and parent-owned monitoring and cleanup are retained.
- Bound model-visible tool output and rendered context by UTF-8 byte budgets;
  compact projections now include explicit omission/truncation markers instead
  of silently dropping data.
- Add durable result field pagination so complete reports remain available
  without replaying unbounded content into model context. Full projections are
  bounded, and array result reads stay compact.
- Make project registry and durable state recoverable through atomic writes,
  generation-aware reconciliation, and safer profile validation. Registry and
  result files now use versioned schema envelopes with legacy migration,
  preserved backups, and fail-closed handling for unknown future versions.
- Extract bounded output projection and Intercom presentation helpers from the
  main extension modules without changing tool behavior or public APIs.
- Add lazy management of diagnostic/lifecycle tools, exact profile selection,
  worker tool restrictions, and configurable notification behavior.
- Add `herd_diagnostics`, a bounded aggregate-only JSON/text health snapshot
  that excludes tasks, prompts, reports, identities, paths, and messages.

### Intercom

- Make `reply` deterministic with exact `replyTo` message IDs, while retaining
  the single-pending-ask compatibility fallback; improve ask/reply correlation
  and disconnected mailbox delivery.
- Return stable message IDs and delivery summaries with send, receive, delivery,
  and receipt timestamps. Fix receipt routing and receipt-rate accounting so
  legitimate receipt bursts do not trip the ordinary request limiter.
- Preserve cancellation and supersede semantics, duplicate acknowledgement
  behavior, and protocol compatibility with existing local Intercom clients.

### Security and resource bounds

- Harden runtime, profile, cwd, and registry paths against symlink redirection;
  repair and enforce restrictive Unix directory/file permissions.
- Add bounded frame, input, attachment, prompt, roster, worker-batch, mailbox,
  output, and serialized-result limits, with explicit timeout/deadline
  separation to prevent resource exhaustion.

### Tests and coverage

- Add model-free lifecycle, registry, durable-store, result-pagination,
  output-bounds, profile, and Herdr integration coverage.
- Expand Intercom broker, protocol, reply-tracker, receipt, mailbox, symlink,
  permission, rate-limit, UI, and compatibility tests, including burst and
  reconnect scenarios.
- Add deterministic lifecycle/output/protocol fuzzing plus short CI and
  opt-in long soak/fault-injection suites for race, reconnect, receipt burst,
  abort, shutdown, and filesystem failure paths.
- Enforce release coverage thresholds for lines, statements, branches, and
  functions, alongside typechecking and extension-load checks.
- Run model-free CI across Ubuntu, macOS, and Windows on Node.js 20 and 22,
  with Pi extension loading isolated to the supported Linux integration job.

### Documentation and assets

- Refresh the root and bundled Intercom READMEs with installation guidance,
  batch/context/lifecycle guarantees, result pagination, troubleshooting, and
  local IPC limitations.
- Add Herdmesh mark/icon artwork and document the vendored Intercom 0.10.2
  package and its MIT license in `THIRD_PARTY_NOTICES.md`.
- Add copy-ready examples for planner/worker handoff, peer groups, persistent
  reviewers, timeout recovery, nested orchestration, and result pagination.

[Unreleased]: https://github.com/arro000/pi-herdmesh/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/arro000/pi-herdmesh/releases/tag/v0.3.0
[0.2.0]: https://github.com/arro000/pi-herdmesh/releases/tag/v0.2.0
