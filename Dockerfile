# OnceRail stdio MCP server (@oncerail/mcp-server) in a minimal container.
# Used by MCP directories and inspectors (for example Glama) to build the server
# and introspect it over stdio (initialize, tools/list).
#
#   docker build -t oncerail-mcp .
#   docker run -i --rm -e ONCERAIL_API_KEY=<agent_key> oncerail-mcp
#
# initialize and tools/list work without ONCERAIL_API_KEY; tool calls that reach
# the OnceRail API need the workspace agent key (list_reconciliation and
# reconcile_action need ONCERAIL_APPROVER_KEY). create_sandbox_workspace needs no key.
FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# The stdio server has zero runtime dependencies, so nothing is installed.
COPY packages/oncerail-mcp/package.json ./packages/oncerail-mcp/package.json
COPY packages/oncerail-mcp/src ./packages/oncerail-mcp/src
COPY LICENSE ./LICENSE

# Run as the unprivileged user that ships with the official Node image.
USER node

ENTRYPOINT ["node", "packages/oncerail-mcp/src/index.js"]
