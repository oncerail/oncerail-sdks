# OnceRail SDKs & MCP Server

[![CI](https://github.com/oncerail/oncerail-sdks/actions/workflows/ci.yml/badge.svg)](https://github.com/oncerail/oncerail-sdks/actions/workflows/ci.yml)

Official client libraries and MCP server for **[OnceRail](https://oncerail.com)** — the action ledger for AI agents.

OnceRail sits around high-impact agent side effects (Stripe refunds, email sends, CRM writes, billing actions) so retries never execute twice, high-risk actions pause for payload-hash-bound human approval, and every committed action produces a tamper-evident receipt and rollback trail.

## Packages

| Package | Path | Description |
| --- | --- | --- |
| `@oncerail/sdk` | [`packages/oncerail-js`](packages/oncerail-js) | Zero-dependency JavaScript / TypeScript SDK (`check`, `claim`, `commit`, `rollback`, `runOnce`) |
| `oncerail` | [`packages/oncerail-py`](packages/oncerail-py) | Sync + async Python SDK (`OnceRail`, `AsyncOnceRailClient`) |
| `@oncerail/mcp-server` | [`packages/oncerail-mcp`](packages/oncerail-mcp) | Stdio MCP server + Claude Code, Cursor, and Smithery setup snippets |

## Remote MCP endpoint (no install required)

Connect any MCP client directly to OnceRail's hosted Streamable HTTP endpoint:

- **Endpoint:** `https://oncerail.com/mcp`
- **Auth:** `Authorization: Bearer <agent_key>`
- **Manifest:** [`https://oncerail.com/.well-known/mcp.json`](https://oncerail.com/.well-known/mcp.json)

## n8n template

- [`templates/n8n-stripe-refund-guardrail.json`](templates/n8n-stripe-refund-guardrail.json): importable n8n workflow (Workflows → Import from File) that checks a Stripe refund with OnceRail before calling Stripe, returns the original receipt on `duplicate`, waits for human approval and claims the single-use commit token on `awaiting_approval`, and stops on `denied`. Setup notes: [`templates/README.md`](templates/README.md).

## Links

- Live sandbox (no signup): [https://oncerail.com](https://oncerail.com)
- Developer docs: [https://oncerail.com/docs](https://oncerail.com/docs)
- OpenAPI spec: [https://oncerail.com/docs/openapi.json](https://oncerail.com/docs/openapi.json)
- HumanLayer migration guide: [https://oncerail.com/migrate/humanlayer](https://oncerail.com/migrate/humanlayer)

## License

MIT
