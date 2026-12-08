import type { PlatformRecord } from "@deployments-ai/db";
import { describe, expect, test } from "bun:test";

import { createChannelBinding, updateChannelBinding } from "./channels.ts";
import {
  deploymentId,
  deployment,
  ids,
  memoryDatabase,
  principal,
  serviceAccountId,
} from "./runtime-lifecycle.fixture.ts";
import type { RuntimeApiDependencies } from "./runtime-support.ts";

const createInput = {
  agentDefinitionId: ids[5]!,
  agentDeploymentId: deploymentId,
  channel: "slack",
  externalChannelId: "C1",
  externalWorkspaceId: "T1",
  idempotencyKey: "shared-channel-binding",
  provider: "slack_edge",
} as const;

function fixture() {
  const memory = memoryDatabase([deployment()]);
  let generated = 10;
  const dependencies = {
    database: memory.database,
    generateId: async () => ids[generated++]!,
    now: () => new Date("2026-07-25T12:00:00.000Z"),
  } as unknown as RuntimeApiDependencies;
  const written = (itemType: PlatformRecord["itemType"]) =>
    memory.transactions
      .at(-1)!
      .flatMap((operation) =>
        operation.kind === "put" && operation.record.itemType === itemType
          ? [operation.record.data as Readonly<Record<string, unknown>>]
          : [],
      );
  return { dependencies, written };
}

describe("Slack shared channel replies", () => {
  test("rejects values other than require_approval and auto", async () => {
    const { dependencies } = fixture();
    const created = await createChannelBinding(principal(), createInput, dependencies);
    for (const slackSharedChannelReplies of ["Auto", "approve", true, 1, {}]) {
      expect(
        createChannelBinding(
          principal(),
          { ...createInput, idempotencyKey: "invalid", metadata: { slackSharedChannelReplies } },
          dependencies,
        ),
      ).rejects.toMatchObject({
        code: "invalid_request",
        message: 'metadata.slackSharedChannelReplies must be "require_approval" or "auto".',
        status: 400,
      });
      expect(
        updateChannelBinding(
          principal(),
          created.data.id,
          { metadata: { slackSharedChannelReplies } },
          dependencies,
        ),
      ).rejects.toMatchObject({ code: "invalid_request", status: 400 });
    }
  });

  test("records each policy change in the binding event and audit trail", async () => {
    const { dependencies, written } = fixture();
    const caller = principal();
    const created = await createChannelBinding(
      caller,
      { ...createInput, metadata: { slackSharedChannelReplies: "auto", team: "a" } },
      dependencies,
    );
    expect(created.data.metadata).toEqual({ slackSharedChannelReplies: "auto", team: "a" });
    expect(written("semantic-event")[0]?.payload).toMatchObject({
      slackSharedChannelReplies: "auto",
    });
    expect(written("audit-event")).toEqual([
      expect.objectContaining({
        action: "channel.binding.shared-channel-replies.changed",
        actor: { id: serviceAccountId, type: "service-account" },
        changes: { slackSharedChannelReplies: { to: "auto" } },
        resourceId: created.data.id,
        resourceType: "channel-binding",
      }),
    ]);

    // Clearing the metadata returns the binding to the default and is a change too.
    const cleared = await updateChannelBinding(
      caller,
      created.data.id,
      { metadata: { team: "a" } },
      dependencies,
    );
    expect(cleared.data.metadata).toEqual({ team: "a" });
    expect(written("semantic-event")[0]?.payload).toEqual({
      slackSharedChannelReplies: "require_approval",
      status: "disabled",
    });
    expect(written("audit-event")).toEqual([
      expect.objectContaining({
        changes: { slackSharedChannelReplies: { from: "auto", to: "require_approval" } },
      }),
    ]);

    // An explicit default is not a change from an unset one.
    await updateChannelBinding(
      caller,
      created.data.id,
      { metadata: { slackSharedChannelReplies: "require_approval", team: "b" } },
      dependencies,
    );
    expect(written("semantic-event")[0]?.payload).toEqual({ status: "disabled" });
    expect(written("audit-event")).toEqual([]);
  });

  test("records nothing extra for a default binding", async () => {
    const { dependencies, written } = fixture();
    await createChannelBinding(principal(), createInput, dependencies);
    expect(written("semantic-event")[0]?.payload).toMatchObject({
      slackSharedChannelReplies: "require_approval",
    });
    expect(written("audit-event")).toEqual([]);
  });
});
