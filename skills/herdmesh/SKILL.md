---
name: herdmesh
description: Use for Herdmesh/Herdr, herd_* orchestration/lifecycle, context handoff/peerGroup, or bundled Intercom peer messaging.
---

# Herdmesh

- Spawn with `herd_spawn`; save its `operationId` and correlate by ID, never task text or pane state. Workers are ephemeral unless `persistent:true`; resume reusable/blocked work with `herd_resume` and clean up with `herd_close`.
- Workers call `herd_report` exactly once with outcome plus concise files/checks/risks (labelled/JSON fallback). Outcomes are `completed|blocked|failed|interrupted`; durable outcome beats transient `idle/done` UI state.
- Parent owns monitoring, result delivery, and cleanup. Workers cannot spawn descendants unless `allowNestedHerd:true`; blockers use `herd_send`, not Intercom. Do not use the parent Herdr pane ID as an Intercom target.
- Use aggregate `herd_wait`/`herd_result` selectors instead of repeated calls. `full:true` is bounded; paginate complete durable data with one selector plus `field`, `offset`, and `limitBytes`. Use `herd_peek`/`herd_list` only for live diagnosis/reconciliation.
- `herd_manage` enables optional controls; `herd_diagnostics` is bounded and content-free. `herd_send` steers; `herd_ask` starts a correlated blocking turn; `herd_interrupt` interrupts.
- Batch input uses either `workers` or `tasks`+optional `names`. Defaults: concurrency 4, startup failure rollback. `waitTimeoutMs` limits parent waiting; `timeoutMs` limits worker execution. Persistent successful workers become idle; ephemeral ones become done.
- `peerGroup:true` (max 32) waits for every new worker's Intercom identity before prompt delivery; peers communicate directly by stable spawn name. Set `readinessTimeoutMs` when needed.
- Context: `fresh` is lean; `handoff` requires concise `handoff` and/or `contextFiles`; `fork` is preflight-limited to 49,152 serialized UTF-8 bytes and ~12,000 tokens. Profiles are exact names from nearest `.pi/agents` (preferred) or `.agents/agents`; omit `agent` for normal Pi defaults.
- Intercom supports `list|list-cwd|send|ask|reply|pending|status|cancel`. Prefer explicit `to`; `cwd` alone requires one peer, `to+cwd` guards routing. Preserve `replyTo`; use `pending` to recover it. Only named `send` queues offline mail.
- Keep prompts small: Herd inputs max 32,000 characters; follow-ups 1,200. Intercom message max 32 KiB UTF-8; inbound model context max 16 KiB UTF-8, including envelope + payload. Reports are bounded (32 items/field, 512 chars/item, 64 KiB structured); paginate large values.
- Ownership: `herdmesh/output-bounds.ts` clipping; `herdmesh/agent-state.ts` reconciliation; `herdmesh/lifecycle.ts` operations; `herdmesh/result-store.ts`/`herdmesh/registry.ts` durability; `herdmesh/config.ts` schemas/limits; `herdmesh/runtime.ts` adapters; `herdmesh/rendering.ts` UI; `herdmesh/extension.ts` orchestration; `herdmesh/herdr.ts` CLI. Change the narrowest module.
