# Third-Party Notices

## pi-intercom

Herdmesh vendors pi-intercom 0.10.2 under `intercom/`, including its broker, client, extension UI, configuration, project-agent integration, tests, and skill.

- Package: `pi-intercom`
- Version: `0.10.2`
- License: MIT
- Upstream package metadata and license: `intercom/package.json`, `intercom/LICENSE`

The vendored source is kept protocol- and configuration-compatible. Herdmesh adds `intercom/transient.ts`, compatibility coverage, and a test-path adjustment for the nested layout; runtime behavior otherwise tracks upstream 0.10.2.
