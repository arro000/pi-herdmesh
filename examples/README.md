# Production examples

These examples are copy-paste Pi tool calls for common Herdmesh orchestration patterns. Run them from a Pi session with Herdmesh and Herdr loaded; replace angle-bracket placeholders with IDs returned by the preceding call.

- [Planner → worker](planner-worker/README.md)
- [Peer-group batch](peer-group-batch/README.md)
- [Persistent reviewer and resume](persistent-reviewer/README.md)
- [Timeout recovery](timeout-recovery/README.md)
- [Nested orchestration](nested-orchestration/README.md)
- [Result pagination](result-pagination/README.md)

All workers are ephemeral unless an example explicitly sets `persistent: true`. Ephemeral panes are cleaned up after settlement; close persistent panes with `herd_close` when finished. Keep operation IDs from every response and use those IDs for waits and results.
