# Contributing to Herdmesh

Thanks for helping improve Herdmesh.

## Setup

```bash
npm install
npm test
npm run check:load
```

## Pull requests

1. Keep lifecycle changes explicit and failure-safe.
2. Keep model-visible descriptions and handoffs compact.
3. Preserve ephemeral-by-default behavior.
4. Add or update tests for registry and state changes.
5. Keep commits focused and explain observable behavior changes.

For lifecycle work, test at least: normal completion, blocker, interruption, reload, persistent resume, and failed startup.
