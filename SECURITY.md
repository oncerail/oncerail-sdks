# Security Policy

OnceRail takes the security of its SDKs and MCP server seriously. Thank you for reporting issues responsibly.

## Reporting a vulnerability

Please report suspected vulnerabilities privately. Do **not** open a public GitHub issue for security problems.

- Email: [security@oncerail.com](mailto:security@oncerail.com)
- Machine-readable contact and policy: <https://oncerail.com/.well-known/security.txt>
- GitHub private advisory: <https://github.com/oncerail/oncerail-sdks/security/advisories/new>

Include, where possible:

- the affected package (`@oncerail/sdk`, `oncerail` for Python, or `@oncerail/mcp-server`) and version or commit,
- a description of the issue and its impact,
- steps or a minimal proof of concept to reproduce it,
- any suggested fix.

Please do not test against other customers' workspaces or data. Use a sandbox workspace from <https://oncerail.com>.

## Response SLA

- **Acknowledgement:** within 24 hours of your report.
- **Triage and initial assessment:** within 3 business days.
- **Fix and disclosure:** we aim to ship a fix promptly according to severity and will coordinate disclosure timing with you. We credit reporters who want to be named.

## Supported versions

| Version | Supported |
| --- | --- |
| 1.x | Yes |
| < 1.0 | No, upgrade to 1.x |

## Scope

In scope: the code in this repository (JavaScript/TypeScript SDK, Python SDK, stdio MCP server, examples and templates) and the OnceRail API at <https://oncerail.com>.

Out of scope: vulnerabilities in third-party services or dependencies that are already publicly disclosed upstream (please still tell us if this repository is affected), and social engineering or denial-of-service testing against production.
