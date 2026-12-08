---
"@agentifiers/deployments-cli": minor
"@agentifiers/deployments-sdk": minor
---

MCP extension tools can now take the `write` and `execute` effects. `createExtensionTool` accepts them for `execution.type: "mcp"`, and `defaultPolicyAction` becomes optional for MCP tools: it defaults to `allow` for reads and `require_approval` for writes and executes. `deployments extension create` no longer requires `--default-action`. Each write or execute call takes a durable claim on the tool call's idempotency key, is never sent again once dispatched, and sends that key to the MCP server in `_meta` as `deployments.ai/idempotencyKey`.
