---
name: herdmesh
description: Use for Herdmesh/Herdr, herd_* orchestration/lifecycle, context handoff/peerGroup, or bundled Intercom peer messaging.
---

# Herdmesh
Herdr workers and bundled Intercom.

## Lifecycle and reports
- `herd_spawn` is ephemeral by default. Keep its `operationId` and correlate by ID, never task text or pane state.
- `herd_wait` and `herd_result` accept `operationIds`/`targets` for stable, deduplicated aggregate reads; use them instead of N per-worker calls. `herd_result full:true` is a bounded projection, while complete durable fields use single-result `field` pagination.
- The parent owns monitoring, delivery, and cleanup. Workers call `herd_report` exactly once with outcome, concise files/checks/risks (or labelled/JSON fallback).
- Workers cannot orchestrate by default; descendants require `allowNestedHerd: true`.
- Outcomes `completed`, `blocked`, `failed`, and `interrupted` are distinct from live Herdr states. A current terminal outcome wins an `idle`/`done` display race. Completed ephemeral workers are `done`; completed persistent workers become reusable `idle`. Use `herd_result` for the terminal record and `herd_peek`/`herd_list` for live state.

## Herd tools and batches
`herd_manage` activates lazy controls (including read-only `herd_diagnostics`); `herd_spawn` starts workers; `herd_report` records completion; `herd_send` sends without waiting; `herd_ask` asks an idle worker; `herd_wait` waits without interrupting; `herd_result` reads durable results; `herd_peek` diagnoses; `herd_list` reconciles; `herd_resume` continues persistent/blocked work; `herd_interrupt` interrupts; `herd_close` cleans up. `herd_diagnostics` returns a bounded aggregate health snapshot (JSON or text) without task, prompt, report, path, or message content.

Use either `workers` (per-worker `task`, `name`, `agent`, `cwd`, `persistent`, `context`, limits, notifications) or shared `tasks` plus optional `names`, never both. `maxConcurrency` defaults to 4 (max 128). `failureMode` defaults to `rollback` (or `keep-successful`). `peerGroup: true` waits for every new worker's full Intercom identity (id, cwd, launch timestamps), bounded by `readinessTimeoutMs` (default 15s, max 120s), and caps groups at 32. `wait: true` opts into waiting; `waitTimeoutMs` limits that wait, while worker `timeoutMs` is its operation deadline. Persistent workers remain reusable; use `herd_resume` for a new turn.

## Context and profiles
`context: "fresh"` sends task/profile/contract. `context: "handoff"` sends supplied `handoff` and/or `contextFiles` (one required); prefer it for large branches. `context: "fork"` copies the active branch only after preflight: max 49,152 serialized UTF-8 bytes and estimated 12,000 tokens (3 bytes/token). Rejection reports measured values, failed checks, limits, and recommends concise handoff. Profiles are exact names in nearest `.pi/agents/<name>.md` or `.agents/agents/<name>.md` (`.pi` wins), max 16 KiB; omit `agent` for normal Pi settings.

## Intercom and routing
Spawn names are stable direct peer targets. Workers use `intercom` with explicit peer `to`, never parent relay. The Herdr parent pane ID is only a `herd_send` blocker target, never an Intercom target; parent Intercom identity is separate or explicitly unavailable. Herd owns lifecycle; blockers use `herd_send`, completion uses `herd_report`.

Intercom actions: `list`, `list-cwd`, `send`, `ask`, `reply`, `pending`, `status`, and `cancel`. Prefer explicit `to`; `cwd` alone selects a sole peer and `to + cwd` guards it. Reply hints include exact `replyTo`; preserve it so concurrent asks remain deterministic, or use `pending` to recover the message ID. Only named `send` queues offline mail. Intercom message max 32 KiB UTF-8; inbound model context max 16 KiB UTF-8, including envelope + payload.

## Limits and boundaries
Herd inputs max 32,000 characters; follow-ups 1,200. Model-visible payloads have a hard 16 KiB UTF-8 ceiling. Tool details are centrally clipped; projected report arrays include an explicit displayed/total/omitted marker when shortened. Use `herd_result` `field`/`offset`/`limitBytes` for durable pages (full records remain bounded). `herd_peek` tail is max 100 (20 default). Reports allow 32 items per field (512-byte items), 32 KiB fallback raw, and 64 KiB structured total. These are context bounds, not worker-task or external-tool safety guarantees; keep groups and prompts small.

Maintainer boundaries: `output-bounds.ts` owns clipping/serialization; `agent-state.ts` live-state normalization/reconciliation; `lifecycle.ts` operation/report transitions; `result-store.ts` and `registry.ts` durable results/registry recovery; `herdmesh.ts` schemas/orchestration/preflight; `herdr.ts` Herdr integration. Keep changes in the narrowest module.
