import { describe, expect, test } from "bun:test";
import { RuntimeToolExecutionKnownFailureError } from "@deployments-ai/agent-runtime";
import {
  AgentDeploymentRecord,
  dataBoundaryOf,
  withCanonicalRecordKeys,
  WorkspaceConnectionAuthorizationRecord,
  type DynamoDatabaseService,
  type PlatformRecord,
  type Ulid,
} from "@deployments-ai/db";
import { RemoteMcpError, type RemoteMcpToolCall } from "@deployments-ai/mcp-client";
import { Schema } from "effect";
import { createDynamoRuntimeMcp } from "./dynamodb-runtime-mcp.ts";
import {
  createDynamoRuntimeProviderMutationClaimStore,
  RuntimeProviderMutationOutcomeUnknownError,
} from "./provider-mutation-claims.ts";
import { createRuntimeToolService, executionPlan } from "./runtime-tools.ts";
import {
  fixtures,
  remoteToolName,
  request,
  tenantMcpAdapter,
  timestamp,
} from "./runtime-mcp-binding.fixture.ts";

const inputSchema = {
  additionalProperties: false,
  properties: { ledgerId: { type: "string" }, memo: { type: "string" } },
  required: ["ledgerId", "memo"],
  type: "object",
};
const tenantWrite = tenantMcpAdapter(inputSchema, {
  defaultPolicyAction: "require_approval",
  effect: "write",
});

/** Stores puts and transactions, so the real claim store keeps state across executions. */
function mutableDatabase(seed: readonly PlatformRecord[]): DynamoDatabaseService {
  const records = new Map(seed.map((item) => [`${item.pk}\u0000${item.sk}`, item]));
  const keyOf = (item: Pick<PlatformRecord, "pk" | "sk">) => `${item.pk}\u0000${item.sk}`;
  return {
    deleteRecord: async () => {},
    getRecord: async (_table, key) => records.get(keyOf(key)),
    putRecord: async (record, condition) => {
      if (condition && records.has(keyOf(record))) {
        throw new Error("ConditionalCheckFailedException");
      }
      records.set(keyOf(record), record);
    },
    queryRecords: async () => ({ items: [] }),
    transactWrite: async (operations) => {
      for (const operation of operations) {
        if (operation.kind === "put") records.set(keyOf(operation.record), operation.record);
        if (operation.kind === "delete") records.delete(keyOf(operation.record));
      }
    },
  };
}

function harness(callTool: (input: RemoteMcpToolCall) => Promise<unknown>) {
  const seeded = fixtures();
  // No pinned tool policy: the tool's own default action decides.
  const deployment = Schema.decodeUnknownSync(AgentDeploymentRecord)(
    withCanonicalRecordKeys({
      ...seeded.deployment,
      data: {
        ...seeded.deployment.data,
        runtimeConfig: {
          ...seeded.deployment.data.runtimeConfig!,
          toolAuthorizations: {
            [tenantWrite.toolName]: {
              authorizationId:
                seeded.deployment.data.runtimeConfig!.toolAuthorizations![tenantWrite.toolName]!
                  .authorizationId,
            },
          },
        },
      },
    }),
  );
  const authorization = Schema.decodeUnknownSync(WorkspaceConnectionAuthorizationRecord)(
    withCanonicalRecordKeys({
      ...seeded.authorization,
      data: {
        ...seeded.authorization.data,
        externalResourceConstraints: { ledgerId: "granted-ledger" },
        resourceScopeHash: "ledger-scope",
      },
    }),
  );
  const database = mutableDatabase([
    seeded.release,
    deployment,
    seeded.connection,
    authorization,
    seeded.server,
  ]);
  const calls: RemoteMcpToolCall[] = [];
  let nextId = 0;
  const mcp = createDynamoRuntimeMcp({
    client: {
      callTool: async (input) => {
        calls.push(input);
        return (await callTool(input)) as never;
      },
    },
    database,
    readCredential: async () => ({
      createdAt: timestamp,
      generation: 3,
      schemaVersion: 1,
      updatedAt: timestamp,
      values: { apiToken: "secret-token" },
    }),
  });
  const service = createRuntimeToolService({
    dataBoundaries: { read: async () => dataBoundaryOf(undefined) },
    egressAllowlists: { read: async () => [] },
    ...mcp,
    generateId: async () => `01ARZ3NDEKTSV4RRFFQ69G7F${String(nextId++).padStart(2, "0")}` as Ulid,
    mutationClaims: createDynamoRuntimeProviderMutationClaimStore(database),
    resolveAuthorizationContext: async () => {
      throw new Error("tenant MCP tools must not resolve provider-native authorization");
    },
    resolveExtensionToolDefinition: async (toolName) =>
      toolName === tenantWrite.toolName ? tenantWrite : undefined,
    resolveProviderCredential: async () => {
      throw new Error("tenant MCP tools must not read provider credentials");
    },
  });
  const writeRequest = {
    ...request(),
    effect: "write" as const,
    idempotencyKey: "run-1:model-tool:0:0",
    input: { ledgerId: "caller-ledger", memo: "Accrue December rent" },
  };
  const authorize = () => service.authorizeToolCall(writeRequest);
  const approvedExecution = async () => {
    const decision = await authorize();
    if (decision.action !== "require-approval" || !decision.executionBinding) {
      throw new Error(`expected an approval, got ${decision.action}`);
    }
    return service.executeToolCall({
      ...writeRequest,
      approvalId: decision.approvalId,
      decision: {
        action: "allow",
        executionBinding: decision.executionBinding,
        reason: decision.reason,
        toolCallId: decision.toolCallId,
      },
      policyAction: "require-approval",
    });
  };
  return { approvedExecution, authorize, calls, service, writeRequest };
}

describe("tenant MCP mutations", () => {
  test("plan as mcp-mutation without a vendor binding", () => {
    const plan = executionPlan(tenantWrite, undefined);
    expect(plan).toMatchObject({
      effect: "write",
      kind: "mcp-mutation",
      mcpToolName: remoteToolName,
    });
    expect(plan).not.toHaveProperty("vendor");
    const read = executionPlan(tenantMcpAdapter(inputSchema), undefined);
    expect(read.kind).toBe("mcp-read");
    expect(read.fingerprint).not.toBe(plan.fingerprint);
  });

  test("need approval and refuse execution without its provenance", async () => {
    const { authorize, calls, service, writeRequest } = harness(async () => {
      throw new Error("must not dispatch");
    });
    const decision = await authorize();
    expect(decision.action).toBe("require-approval");
    if (decision.action !== "require-approval" || !decision.executionBinding) return;
    expect(
      service.executeToolCall({
        ...writeRequest,
        decision: {
          action: "allow",
          executionBinding: decision.executionBinding,
          reason: decision.reason,
          toolCallId: decision.toolCallId,
        },
      }),
    ).rejects.toBeInstanceOf(RuntimeToolExecutionKnownFailureError);
    expect(calls).toHaveLength(0);
  });

  test("send the idempotency key in _meta with constrained arguments, then replay", async () => {
    const { approvedExecution, calls } = harness(async (input) => {
      input.onToolCallDispatch?.();
      return { isError: false, result: { content: [{ text: "Entry posted", type: "text" }] } };
    });

    const first = await approvedExecution();
    expect(first.outputSummary).toBe("Entry posted");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      arguments: { ledgerId: "granted-ledger", memo: "Accrue December rent" },
      meta: { "deployments.ai/idempotencyKey": "run-1:model-tool:0:0" },
      toolName: remoteToolName,
    });

    const replayed = await approvedExecution();
    expect(replayed.outputSummary).toBe("Entry posted");
    expect(calls).toHaveLength(1);
  });

  test("never redispatch after a dispatched call fails", async () => {
    const { approvedExecution, calls } = harness(async (input) => {
      input.onToolCallDispatch?.();
      throw new RemoteMcpError("timeout", "MCP call exceeded 60000 ms.");
    });

    const first = await approvedExecution().catch((cause: unknown) => cause);
    const retried = await approvedExecution().catch((cause: unknown) => cause);
    expect(first).toBeInstanceOf(RuntimeProviderMutationOutcomeUnknownError);
    expect(retried).toBeInstanceOf(RuntimeProviderMutationOutcomeUnknownError);
    expect(calls).toHaveLength(1);
  });
});
