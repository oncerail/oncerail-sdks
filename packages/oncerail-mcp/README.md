# @oncerail/mcp-server

Stdio MCP server for [OnceRail](https://oncerail.com), the action ledger for AI agents. It exposes the OnceRail MCP tools over newline-delimited JSON-RPC 2.0 on stdin/stdout and maps each call to the live HTTPS API at `https://oncerail.com/v1`.

| Tool | What it does | API call |
| --- | --- | --- |
| `create_sandbox_workspace` | Mint a fresh sandbox workspace with no API key. Returns `workspace_id`, `agent_key`, and `approver_key`. | `POST /v1/sandbox/session` |
| `check_action` | Lock an agent side effect before executing it. Returns `proceed`, `duplicate`, `awaiting_approval`, or `denied`. | `POST /v1/actions/check` |
| `wait_for_approval` | Poll an action until a human decision is recorded or the approval expires. | `GET /v1/actions/{action_id}` |
| `claim_action` | Claim the single-use `commit_token` for an action that returned `proceed` or was approved. For gated actions, poll `get_action_receipt` until status is `approved`, then claim once. Pass the optional `payload_hash` from `check_action`, or omit it to load the stored hash. A second claim returns a conflict. | `GET /v1/actions/{action_id}` (when `payload_hash` is omitted), then `POST /v1/actions/{action_id}/claim` |
| `commit_action` | Record the provider receipt after the side effect. The `commit_token` is single-use. | `POST /v1/actions/{action_id}/commit` |
| `rollback_action` | Record reversal proof and mark a committed action `rolled_back`. Needs the `rollback_token` from commit. | `POST /v1/actions/{action_id}/rollback` |
| `get_action_receipt` | Return the action, provider receipt, and hash-chained audit events. | `GET /v1/actions/{action_id}` |
| `list_reconciliation` | List the workspace actions in `needs_reconciliation`. Needs `ONCERAIL_APPROVER_KEY`. | `GET /v1/reconciliation` |
| `reconcile_action` | Resolve a `needs_reconciliation` action. Needs `ONCERAIL_APPROVER_KEY`. | `POST /v1/actions/{action_id}/reconcile` |

Zero runtime dependencies. Requires Node.js 18 or newer.

## Get a key

Open the live sandbox at [https://oncerail.com](https://oncerail.com) or create a workspace at [https://oncerail.com/workspace](https://oncerail.com/workspace). Each workspace gets two keys:

- **Agent key**: used by MCP clients and agents for check, commit, rollback, and receipts.
- **Approver key**: used only by a human (or the approval page) to approve or reject a gated action. Agent keys are rejected on decisions.

Never put the approver key in an MCP client. The MCP server only needs the agent key.

## Option A: local stdio server (`src/index.js`)

`@oncerail/mcp-server` is not on the npm registry yet, so run it from this folder (or from the public repo once published). Use an absolute path in client configs.

```bash
git clone <repo-url> oncerail-mcp   # or copy this folder
cd oncerail-mcp
ONCERAIL_API_KEY=<agent_key> node src/index.js
```

Environment variables:

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `ONCERAIL_API_KEY` | yes, for tool calls | none | Workspace agent key, sent as `Authorization: Bearer <agent_key>`. |
| `ONCERAIL_BASE_URL` | no | `https://oncerail.com` | Override only for testing. |

### Claude Code (stdio)

```bash
claude mcp add --env ONCERAIL_API_KEY=<agent_key> --transport stdio oncerail -- node /absolute/path/to/oncerail-mcp/src/index.js
```

Or in `.mcp.json`:

```json
{
  "mcpServers": {
    "oncerail": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/oncerail-mcp/src/index.js"],
      "env": {
        "ONCERAIL_API_KEY": "<agent_key>"
      }
    }
  }
}
```

### Cursor (stdio)

In `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "oncerail": {
      "command": "node",
      "args": ["/absolute/path/to/oncerail-mcp/src/index.js"],
      "env": {
        "ONCERAIL_API_KEY": "<agent_key>"
      }
    }
  }
}
```

### Smithery (stdio)

Smithery shut down its MCP proxy, CLI, and hosted connections on 31 October 2026 and now works as a public directory that points to each vendor's own server. There is no Smithery-hosted URL to install from. List the stdio server with this client config, which is the same block Claude Desktop and most directory users paste:

```json
{
  "mcpServers": {
    "oncerail": {
      "command": "node",
      "args": ["/absolute/path/to/oncerail-mcp/src/index.js"],
      "env": {
        "ONCERAIL_API_KEY": "<agent_key>"
      }
    }
  }
}
```

Once the package is published to npm, `node /absolute/path/...` can be replaced with `"command": "npx", "args": ["-y", "@oncerail/mcp-server"]`.

## Option B: remote HTTP endpoint (`https://oncerail.com/mcp`)

The remote endpoint speaks MCP JSON-RPC 2.0 over Streamable HTTP and takes the agent key as a bearer header:

```
POST https://oncerail.com/mcp
Authorization: Bearer <agent_key>
Content-Type: application/json
Accept: application/json, text/event-stream
```

The remote endpoint and tool manifest ([https://oncerail.com/.well-known/mcp.json](https://oncerail.com/.well-known/mcp.json)) are live.

### Claude Code (remote HTTP)

```bash
claude mcp add --transport http oncerail https://oncerail.com/mcp \
  --header "Authorization: Bearer <agent_key>"
```

Or in `.mcp.json` (Claude Code requires `"type": "http"` on any entry that has a `url`):

```json
{
  "mcpServers": {
    "oncerail": {
      "type": "http",
      "url": "https://oncerail.com/mcp",
      "headers": {
        "Authorization": "Bearer <agent_key>"
      }
    }
  }
}
```

### Cursor (remote HTTP)

```json
{
  "mcpServers": {
    "oncerail": {
      "url": "https://oncerail.com/mcp",
      "headers": {
        "Authorization": "Bearer <agent_key>"
      }
    }
  }
}
```

To keep the key out of the file, set `ONCERAIL_AGENT_KEY` in your environment and use `"Authorization": "Bearer ${env:ONCERAIL_AGENT_KEY}"`.

### Smithery (remote HTTP)

A Smithery listing shows the server's direct MCP URL under **Connect**. For OnceRail that URL is:

```
https://oncerail.com/mcp
```

Clients connect to it directly with the agent key header, for example:

```json
{
  "mcpServers": {
    "oncerail": {
      "url": "https://oncerail.com/mcp",
      "headers": {
        "Authorization": "Bearer <agent_key>"
      }
    }
  }
}
```

## How an agent should use the tools

1. Call `check_action` with a stable `idempotency_key` before any side effect (refund, email send, CRM write).
2. Only execute the provider call when the result is `proceed`.
3. If check returns `awaiting_approval`, do not execute. Poll `get_action_receipt` (or `wait_for_approval`) until `status` is `approved`. GET never returns `commit_token`.
4. Call `claim_action` once with `action_id`. It returns `{ action_id, status: "proceed", commit_token, payload_hash, expires_at }`. A second claim, or a claim before approval, returns a conflict (HTTP 409).
5. After a successful claim, call the provider, then call `commit_action` with the claimed `commit_token`, `payload_hash`, `outcome`, and `provider_receipt_id`.
6. Do not execute on `duplicate`, `awaiting_approval`, or `denied`. A `duplicate` returns the original action and receipt.
7. Use `get_action_receipt` to show the receipt and audit chain, and `rollback_action` to record a reversal.

Default sandbox policy: auto-approve when `amount < 50` and `recipient_count < 10`; require human approval when `amount >= 50` or `recipient_count >= 10`; deny `billing.delete_account`.

A decision or commit whose `payload_hash` does not match the locked action is rejected with HTTP 409 `payload_hash_mismatch`, so an approval cannot be reused after the amount or parameters change.

## Smoke test

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | node src/index.js
```

## 0.1.2

- `claim_action` forwards the optional `payload_hash`, or loads the stored hash first when none is passed. Earlier versions failed with `payload_hash is required.`
- `commit_action` now lists `payload_hash` as required, and `reconcile_action` lists `owner` and `provider_evidence` as required, matching the API.
- `check_action` exposes the optional `payload` field.

## Develop

```bash
npm test
```

API reference: [OpenAPI](https://oncerail.com/docs/openapi.json) · [llms.txt](https://oncerail.com/llms.txt) · [MCP manifest](https://oncerail.com/.well-known/mcp.json) · [HumanLayer migration](https://oncerail.com/migrate/humanlayer)

## License

MIT
