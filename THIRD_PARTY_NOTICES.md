# Third-Party Notices

## Intercom (bundled messaging subsystem)

Herdmesh's `intercom/` subsystem originates from pi-intercom 0.10.2 (MIT) by
Nico Bailon and contributors. It is fully integrated into pi-herdmesh: it ships
as part of this package, is versioned and released with it, and no longer has a
separate package manifest or independent release lifecycle.

- Origin: `pi-intercom` 0.10.2
- License: MIT (the repository LICENSE covers the whole package)
- Wire protocol: the broker protocol name remains `pi-intercom` for on-disk and
  running-broker compatibility; this identifier does not imply an external
  dependency.
