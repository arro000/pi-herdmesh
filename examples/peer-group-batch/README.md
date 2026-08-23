# Peer-group batch

Launch a small batch whose members all know the names of their peers after the Intercom readiness barrier. Use direct Intercom calls for peer communication; do not relay routine messages through the parent.

## Calls

Start at most 32 workers in a peer group. `peerGroup: true` waits for every new worker identity before delivering any task. `wait: true` waits for terminal operation records after startup.

```typescript
herd_spawn({
  tasks: [
    "Review API compatibility. Use intercom to ask the other peers for their findings, then submit herd_report.",
    "Review test coverage. Use intercom to share important gaps with the named peers, then submit herd_report.",
    "Review documentation impact. Use intercom to coordinate with the named peers, then submit herd_report."
  ],
  names: ["api-review", "test-review", "docs-review"],
  peerGroup: true,
  readinessTimeoutMs: 30000,
  maxConcurrency: 3,
  failureMode: "rollback",
  timeoutMs: 600000,
  wait: true,
  waitTimeoutMs: 600000,
  notify: "never"
})
```

The peer-group context injected into each worker contains stable peer names. Within a worker, use only documented Intercom actions, for example:

```typescript
intercom({ action: "list-cwd" })
intercom({ action: "send", to: "test-review", message: "What compatibility risks did you find?" })
```

Copy every operation ID from the indexed batch response, then read the aggregate projection:

```typescript
herd_result({
  operationIds: ["<api-operation-id>", "<test-operation-id>", "<docs-operation-id>"],
  full: true
})
```

For a batch that was started without `wait: true`, wait later with the same IDs:

```typescript
herd_wait({
  operationIds: ["<api-operation-id>", "<test-operation-id>", "<docs-operation-id>"],
  timeoutMs: 600000
})
```

## Limits and cleanup

- `peerGroup` supports at most 32 workers; `readinessTimeoutMs` is 1,000–120,000 ms (default 15,000), and `maxConcurrency` is 1–128 (default 4).
- `failureMode: "rollback"` (the default) closes workers if startup fails. Peer-group readiness failure always rolls back unlaunched-task sessions.
- These workers are ephemeral and close after settlement. If a parent wait times out, the workers continue; use `herd_wait` by operation IDs, or explicitly close any still-managed worker by name:

```typescript
herd_close({ target: "api-review" })
herd_close({ target: "test-review" })
herd_close({ target: "docs-review" })
```

Only close workers that are still active; settled ephemeral rows have already been cleaned up.
