# Security policy

Herdmesh and its child Pi processes run with the user's permissions.

Please report vulnerabilities privately through [GitHub's private vulnerability reporting](https://github.com/arro000/pi-herdmesh/security/advisories/new) instead of opening a public issue. Include affected versions, reproduction steps, impact, and any suggested mitigation. Supported security fixes target the latest release.

Project-local profiles in `.pi/agents` and `.agents/agents` are repository-controlled instructions. Review and trust a project before running them. Herdmesh rejects profile traversal, out-of-directory symlinks, oversized profiles, and invalid thinking levels. Runtime state and Intercom artifacts reject pre-existing symlink/reparse-point directory components and non-regular files.

These checks are not a sandbox against a concurrent same-user process. Node does not provide an `openat`-style directory-handle API for the required operations, so component replacement after validation (TOCTOU) cannot be treated as a guaranteed protection. The checks are intended to fail closed for pre-existing symlinks and direct artifact redirection, not to defend against an actively racing same-user attacker.
