# Persistent reviewer and resume

Keep a reviewer pane reusable for several correlated turns. Persistence is explicit: a successful turn becomes idle, while failed, interrupted, or blocked turns remain resumable.

## Calls

Start one persistent reviewer and wait for its first terminal operation:

```typescript
herd_spawn({
  name: "security-reviewer",
  task: "Review the authentication changes for security regressions. Do not edit files. Submit herd_report with findings and outcome completed, blocked, or failed.",
  persistent: true,
  context: "fresh",
  timeoutMs: 600000,
  wait: true,
  waitTimeoutMs: 600000,
  notify: "never"
})
```

After the response reports completion, send a new correlated turn to the same live pane:

```typescript
herd_resume({
  target: "security-reviewer",
  task: "Re-check the review against the latest test results. Focus only on unresolved risks and submit a new structured herd_report.",
  wait: true,
  timeoutMs: 600000
})
```

Each call returns a new operation ID. Read either operation independently:

```typescript
herd_result({ operationId: "<first-operation-id>", full: true })
herd_result({ operationId: "<resume-operation-id>", full: true })
```

Inspect live state without changing it when deciding whether another resume is safe:

```typescript
herd_peek({ target: "security-reviewer", includeResult: true })
```

## Limits and cleanup

- `herd_resume` requires a live persistent worker (or an ephemeral worker whose current operation is blocked); do not resume while it is working or still starting.
- `herd_resume` tasks are limited to 32,000 characters and its `timeoutMs` is 1,000 ms–24 hours.
- Persistence keeps the pane open after success. Close it explicitly when the review is complete:

```typescript
herd_close({ target: "security-reviewer" })
```

`herd_close` removes the managed row and pane. Durable terminal results remain available by operation ID.
