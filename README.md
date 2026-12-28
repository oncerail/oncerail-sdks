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

## Examples

| Example | Path | Description |
| --- | --- | --- |
| LangGraph refund agent (Python) | [`examples/langgraph-refund-agent`](examples/langgraph-refund-agent) | `safe_stripe_refund` tool guard on the Python SDK: proceed, duplicate retry, approval pause with `interrupt()`, then `resume_after_approval` claims, refunds, and commits |
| OpenAI Agents SDK (TypeScript / Node) | [`examples/openai-agents-sdk`](examples/openai-agents-sdk) | `issue_stripe_refund` `tool()` wrapper on `@oncerail/sdk`, plain ESM for Node 20 with no npm installs, plus `resumeAfterApproval` |
| CrewAI refund agent (Python) | [`examples/crewai-refund-agent`](examples/crewai-refund-agent) | `OnceRailStripeRefundTool` `BaseTool` for `Agent(tools=[...])` on the Python SDK, with `resume_after_approval` claiming the single-use commit token after approval; runs without CrewAI installed |
| Vercel AI SDK (TypeScript / Node) | [`examples/vercel-ai-sdk`](examples/vercel-ai-sdk) | `issueStripeRefund` `tool({ description, parameters, execute })` wrapper on `@oncerail/sdk` for `generateText({ model, tools })`, plain ESM for Node 20 with no npm installs, plus `resumeAfterApproval` |

## n8n template

- [`templates/n8n-stripe-refund-guardrail.json`](templates/n8n-stripe-refund-guardrail.json): importable n8n workflow (Workflows → Import from File) that checks a Stripe refund with OnceRail before calling Stripe, returns the original receipt on `duplicate`, waits for human approval and claims the single-use commit token on `awaiting_approval`, and stops on `denied`. Setup notes: [`templates/README.md`](templates/README.md).

## Shadow mode and fail-open / fail-closed

```ts
const rail = new OnceRail({ apiKey, mode: "shadow", onUnavailable: "fail_closed", timeoutMs: 5000 });
const check = await rail.check({ idempotencyKey, agentId, actionType: "crm.update", targetRef, summary });
// Shadow mode records what policy would decide and still lets the side effect run.
// fail_closed (default) throws on timeout, connection error or 5xx. fail_open returns { status: "bypassed_fail_open", bypassed: true, reason } instead.
// 401, 403 and 409 are never bypassed. Python: OnceRail(mode="shadow", on_unavailable="fail_open", timeout_seconds=5.0).
```

## Reconciliation Queue

If a claim succeeds and commit never arrives, the action moves to `needs_reconciliation`. The default claim TTL is 300 seconds. Pass an optional claim TTL to shorten or lengthen that window. Listing and resolving the queue requires the workspace approver key. Agent keys get HTTP 403.

```ts
const claimed = await rail.claim(actionId, { claimTtlSeconds: 300 });
const queue = await rail.listReconciliation({ approverKey });
await rail.reconcile(actionId, {
  approverKey,
  owner: "finance",
  providerEvidence: "re_123",
  resolution: "reconciled_succeeded", // or reconciled_failed, reconciled_rolled_back
  providerReceiptId: "re_123",
  notes: "Matched in Stripe before resolving.",
});
```

Python: `rail.claim(action_id, claim_ttl_seconds=300)`, `rail.list_reconciliation(approver_key)`, and `rail.reconcile(action_id, "reconciled_succeeded", approver_key=approver_key, owner="finance", provider_evidence="re_123")`.

MCP: set `ONCERAIL_APPROVER_KEY` and call `list_reconciliation` or `reconcile_action`. `claim_action` accepts optional `claim_ttl_seconds`.

## Links

- Live sandbox (no signup): [https://oncerail.com](https://oncerail.com)
- Developer docs: [https://oncerail.com/docs](https://oncerail.com/docs)
- OpenAPI spec: [https://oncerail.com/docs/openapi.json](https://oncerail.com/docs/openapi.json)
- HumanLayer migration guide: [https://oncerail.com/migrate/humanlayer](https://oncerail.com/migrate/humanlayer)

## Run the stdio MCP server in Docker

The root [`Dockerfile`](Dockerfile) builds a minimal `node:22-alpine` image that runs [`packages/oncerail-mcp`](packages/oncerail-mcp) over stdio as a non-root user. MCP directories and inspectors can use it to start the server and read its tool list.

```bash
docker build -t oncerail-mcp .
docker run -i --rm -e ONCERAIL_API_KEY=<agent_key> -e ONCERAIL_APPROVER_KEY=<approver_key> oncerail-mcp
```

`initialize` and `tools/list` work without any key, so inspection succeeds before keys are configured. `create_sandbox_workspace` also needs no key. Other tool calls need `ONCERAIL_API_KEY`, and `list_reconciliation` and `reconcile_action` need `ONCERAIL_APPROVER_KEY`.

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability privately to `security@oncerail.com`.

## License

MIT
