# Nested orchestration

Enable nested orchestration only when a worker must own a sub-batch. The outer parent remains responsible for the outer worker; the nested worker owns and cleans up its children.

## Calls

Spawn a coordinator with `allowNestedHerd: true`. The task is explicit about the child lifecycle and uses only ephemeral children.

```typescript
herd_spawn({
  name: "subtask-coordinator",
  task: "You are the coordinator. Split this audit into two focused subtasks. Call herd_spawn with a tasks array, stable names, maxConcurrency: 2, wait: true, and notify: never. Keep child workers ephemeral. Use the returned operation IDs with herd_result (or herd_wait if needed), synthesize the findings, submit one herd_report for this coordinator, and do not leave persistent children running.",
  allowNestedHerd: true,
  context: "fresh",
  timeoutMs: 600000,
  wait: true,
  waitTimeoutMs: 600000,
  notify: "never"
})
```

The coordinator's child call can follow this shape inside its managed pane:

```typescript
herd_spawn({
  tasks: [
    "Audit input validation. Do not edit files; submit herd_report.",
    "Audit authorization checks. Do not edit files; submit herd_report."
  ],
  names: ["validation-audit", "authorization-audit"],
  maxConcurrency: 2,
  failureMode: "rollback",
  timeoutMs: 300000,
  wait: true,
  waitTimeoutMs: 300000,
  notify: "never"
})
```

After the outer response, inspect its operation by ID:

```typescript
herd_result({ operationId: "<coordinator-operation-id>", full: true })
```

## Limits and cleanup

- Workers cannot use orchestrator tools unless the parent explicitly sets `allowNestedHerd: true`; this setting applies to the coordinator's managed session.
- Keep nesting shallow and bounded. Each `tasks` array has 1–128 entries; use `maxConcurrency` 1–128. For a peer group, the separate cap is 32 workers.
- The outer coordinator is ephemeral and closes after settlement. Its ephemeral children are owned by it and close after settlement; if a child is persistent, the coordinator must call `herd_close` for that child before reporting. If the outer wait times out and the coordinator is still managed, the parent can stop it with:

```typescript
herd_close({ target: "subtask-coordinator" })
```

If the coordinator fails before child cleanup, inspect its child roster from that pane and close any named persistent child from the owning session.
