# Result pagination

Read large durable reports without replaying them into model context. `herd_result` field pagination is single-result only and slices UTF-8 bytes.

## Calls

Ask a worker to produce a structured report with enough detail to require more than one page:

```typescript
herd_spawn({
  name: "large-report",
  task: "Perform a read-only inventory of the repository. Submit herd_report with outcome completed, a concise summary, and useful file/check entries; keep the report within the documented report limits.",
  timeoutMs: 600000,
  wait: true,
  waitTimeoutMs: 600000,
  notify: "never"
})
```

Use the returned operation ID for the first page. A page is a JSON envelope containing `value`, `offset`, `totalBytes`, `complete`, and (when more data remains) `nextOffset`.

```typescript
herd_result({
  operationId: "<report-operation-id>",
  field: "report.raw",
  offset: 0,
  limitBytes: 4096
})
```

If `complete` is false, pass the returned `nextOffset` unchanged to fetch the next page:

```typescript
herd_result({
  operationId: "<report-operation-id>",
  field: "report.raw",
  offset: 4096,
  limitBytes: 4096
})
```

Replace `4096` with the numeric `nextOffset` returned by the previous response. The same mechanism works for structured list fields. Use one field and one operation at a time:

```typescript
herd_result({
  operationId: "<report-operation-id>",
  field: "report.files",
  offset: 0,
  limitBytes: 4096
})
```

For a quick bounded overview, use `full: true` instead of a field, but never combine `full` with `field`, `offset`, or array selectors:

```typescript
herd_result({ operationId: "<report-operation-id>", full: true })
```

## Limits and cleanup

- `field` accepts `report.raw`, `operation.prompt`, `report.files`, `report.checks`, `report.risks`, or `record`; it cannot be combined with `full` or `operationIds`/`targets`.
- `limitBytes` is 128–8,192 bytes (the implementation may cap a page at 6,144 bytes to reserve envelope space); offsets are UTF-8 byte offsets, not character indexes.
- Model-visible output is bounded at 16 KiB. Reports allow at most 32 entries per list (512 characters each), a 16,000-character summary, and 64 KiB structured storage.
- This worker is ephemeral and normally closes automatically. If it is still active after a parent wait timeout, wait by operation ID or explicitly close it before leaving the session:

```typescript
herd_close({ target: "large-report" })
```

Only close it while the worker is still managed; settled ephemeral rows have already been removed.
