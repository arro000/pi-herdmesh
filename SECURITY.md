# Security policy

Herdmesh and its child Pi processes run with the user's permissions.

Please report vulnerabilities privately to the repository maintainers instead of opening a public issue. Include affected versions, reproduction steps, impact, and any suggested mitigation. Supported security fixes target the latest release.

Project-local profiles in `.pi/agents` and `.agents/agents` are repository-controlled instructions. Review and trust a project before running them. Herdmesh rejects profile traversal, out-of-directory symlinks, oversized profiles, and invalid thinking levels.
