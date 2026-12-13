# Security Policy

## Architecture & Trust Model

`lira` runs **100% locally on your machine**:

- **Loopback only:** The server binds exclusively to `127.0.0.1` and enforces loopback host and same-origin checks (`localMediaRequest`) on API routes. Do **not** reverse-proxy or expose it to a network.
- **Credential storage:** Setup asks where to keep your Atlassian email and API token, and Preferences → Jira connection can move it later:
  - **System keychain** (macOS Keychain, Windows Credential Manager or libsecret, service `Lira`): encrypted at rest by the OS. Lira releases are signed without an Apple Team ID, so on macOS the keychain asks for your login password after each Lira update.
  - **Private file** (`secrets/jira-credential.json`, folder `0700`, file `0600`): plain text protected by file permissions. Any process running as you, or a backup of that folder, can read it.
  - `JIRA_EMAIL` and `JIRA_TOKEN` in the server's environment override both. The token is never written to SQLite, JSON responses, exports or browser storage.
- **No external relay or telemetry:** Credentials are sent only to the Jira Cloud origin you configure over HTTPS. There is no cloud backend or third-party telemetry.
- **Write gating:** Edits are sent to Jira only when explicitly enabled during setup (and never in `bun run dev` or with `JIRA_WRITES=off`).

## Reporting a Vulnerability

If you discover a security vulnerability (for example: credential leakage, CSRF/origin bypass, SSRF, or XSS in rendered Jira content), please **do not open a public issue**.

Instead, report it privately via GitHub's **Security Advisories** (*Security → Report a vulnerability*) on this repository. Include reproduction steps and affected versions/commits. We aim to acknowledge reports within 48 hours.
