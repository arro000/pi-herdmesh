# Timeout recovery

Use a short worker deadline to demonstrate that operation timeout and parent wait timeout are different controls. Recover on a persistent pane after inspecting the semantic terminal result.

## Calls

Start a persistent worker with a one-second operation deadline but a shorter parent wait deadline. The task should take longer than one second; `waitTimeoutMs` does not interrupt it.

```typescript
herd_spawn({
  name: "bounded-review",
  task: "Perform a deliberately thorough, read-only review of the repository and submit herd_report. This work is expected to exceed the one-second worker deadline.",
  persistent: true,
  timeoutMs: 1000,
  wait: true,
  waitTimeoutMs: 100,
  notify: "never"
})
```

When the inline wait reports its timeout, retain the operation ID and inspect the live pane and durable record. If the worker has not reached its deadline yet, wait by operation ID; otherwise `herd_result` returns the failed timeout record.

```typescript
herd_peek({ target: "bounded-review", includeResult: true })
herd_wait({ operationId: "<timed-operation-id>", timeoutMs: 5000 })
herd_result({ operationId: "<timed-operation-id>", full: true })
```

A persistent worker that timed out is reusable. Resume it with a realistic deadline and a narrower recovery task:

```typescript
herd_resume({
  target: "bounded-review",
  task: "Recover from the timed-out review. Inspect only the authentication and authorization paths, run focused checks, and submit herd_report.",
  wait: true,
  timeoutMs: 300000
})
```

Read the new operation by the operation ID returned from `herd_resume`:

```typescript
herd_result({ operationId: "<recovery-operation-id>", full: true })
```

## Limits and cleanup

- `timeoutMs` is the worker operation deadline (minimum 1,000 ms); `waitTimeoutMs` is only the parent wait deadline (minimum 100 ms). A wait timeout is not an interrupt.
- A timeout is a semantic `failed` result even if a live pane briefly displays `idle`/`done`; use `herd_result` as the authoritative record.
- The persistent pane remains open after recovery. Always clean it up when finished:

```typescript
herd_close({ target: "bounded-review" })
```
