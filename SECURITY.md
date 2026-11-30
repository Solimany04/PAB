# Security policy

## Supported versions

Only the latest release receives fixes.

## Reporting a vulnerability

Please report vulnerabilities privately through [GitHub security advisories](https://github.com/Solimany04/PAB/security/advisories/new), not in a public issue. Include steps to reproduce and the version you tested. You should get a reply within a week.

## Threat model

The bridge runs entirely on your machine and drives a browser session that is signed in to your own account, so the main risks are other local software or web pages reaching that session. The design limits this as follows:

- The WebSocket server binds to `127.0.0.1` only.
- Browser connections are accepted only from `chrome-extension://` origins, and can be pinned to a single extension ID with `GEMINI_EXTENSION_ID`. Ordinary web pages can't connect.
- Peer server instances are recognised by a custom header with no `Origin`, which browsers can't produce.
- The extension intercepts only downloads from the provider's own domains, and only while a job is waiting for one.
- No credentials, cookies or tokens are read or stored by the bridge. It uses the page as the signed-in user sees it.

Out of scope: anything that already runs as your user account on the same machine.
