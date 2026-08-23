# Planner → worker

Use a short-lived planner to produce a bounded handoff, then give that handoff to an implementation worker. This keeps the second prompt focused and avoids copying the parent branch.

## Calls

1. Ask the planner for a plan only. The planner is ephemeral by default and is waited inline.

```typescript
herd_spawn({
  name: "release-planner",
  task: "Inspect the repository and produce an implementation plan for the requested change. Do not edit files. Submit herd_report with outcome completed, checks containing the checks the implementation worker should run, and a concise summary.",
  context: "fresh",
  timeoutMs: 300000,
  wait: true,
  waitTimeoutMs: 300000,
  notify: "never"
})
```

2. Copy the complete operation ID from the response. Read the plan from durable storage. `full: true` is only a bounded projection; use a field page when the plan is longer than the inline result.

```typescript
herd_result({
  operationId: "<planner-operation-id>",
  field: "report.raw",
  offset: 0,
  limitBytes: 4096
})
```

If the response has `nextOffset`, request another page with that UTF-8 byte offset. Put the resulting plan (not the tool envelope) in `<planner-plan>` below.

3. Start the implementation worker with a curated handoff and explicit files. A handoff requires non-empty `handoff` text or at least one `contextFiles` entry.

```typescript
herd_spawn({
  name: "planned-implementation",
  task: "Implement the plan in the handoff. Keep the change scoped to the listed files, run the requested checks, and submit herd_report with outcome completed/blocked/failed as appropriate.",
  context: "handoff",
  handoff: "<planner-plan>",
  contextFiles: ["src/feature.ts", "src/feature.test.ts"],
  timeoutMs: 600000,
  wait: true,
  waitTimeoutMs: 600000,
  notify: "never"
})
```

4. Inspect the implementation result using its returned operation ID:

```typescript
herd_result({ operationId: "<implementation-operation-id>", full: true })
```

## Limits and cleanup

- Tasks are limited to 32,000 characters; `handoff` is limited to 16,000 characters and `contextFiles` to 64 paths (each path up to 4,096 characters).
- Worker deadlines (`timeoutMs`) are independent of parent wait deadlines (`waitTimeoutMs`); a wait timeout does not interrupt work.
- Both workers are ephemeral and normally close automatically after settlement. If a wait times out and you need to stop an active worker, inspect it and explicitly close it by name (only while it is still managed):

```typescript
herd_peek({ target: "planned-implementation", includeResult: true })
herd_close({ target: "planned-implementation" })
// Use the planner name instead when the planner is the still-active worker.
// herd_close({ target: "release-planner" })
```

Otherwise wait again by operation ID and let ephemeral cleanup run.
