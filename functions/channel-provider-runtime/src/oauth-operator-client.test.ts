import { describe, expect, test } from "bun:test";
import {
  CODE_PROVIDER_DEFINITION_INPUTS,
  OAUTH_REFRESH_REQUEST_KIND,
  parsePlatformOAuthAppRegistry,
  type OperatorOAuthClient,
} from "@deployments-ai/providers";

import { handleOAuthApi } from "./oauth-callbacks.ts";
import { refreshOAuthConnection, type OAuthRefreshDependencies } from "./oauth-refresh.ts";
import {
  CONNECTION_ID,
  formBody,
  header,
  jsonResponse,
  oauthHarness,
  SCOPE,
  seedVendorAttempt,
  seedVendorConnection,
  SLACK_ENDPOINT,
  STATE,
  type OAuthHarness,
} from "./oauth-test-support.ts";

const SLACK_OPERATOR: OperatorOAuthClient = {
  clientId: "operator-slack-client",
  providerKey: "slack_mcp",
  secretArn: "arn:aws:secretsmanager:us-east-2:123456789012:secret:slack-AbCdEf",
};
const GOOGLE_OPERATOR: OperatorOAuthClient = {
  clientId: "operator-google-client",
  providerKey: "google_search_console",
  secretArn: "arn:aws:secretsmanager:us-east-2:123456789012:secret:google-AbCdEf",
};
const READONLY_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

function callbackEvent(provider: string) {
  return {
    pathParameters: { provider },
    queryStringParameters: { code: "auth-code", state: STATE },
    requestContext: {
      http: { method: "GET", path: `/public/provider-connections/oauth/callback/${provider}` },
    },
  };
}

function persistedConnection(harness: OAuthHarness) {
  const put = (harness.authorizations[0] ?? []).find(
    (operation) => operation.kind === "put" && operation.record.itemType === "provider-connection",
  );
  if (!put || put.kind !== "put" || put.record.itemType !== "provider-connection") {
    throw new Error("No provider connection was persisted.");
  }
  return put.record.data;
}

function slackHarness(operator: OperatorOAuthClient = SLACK_OPERATOR) {
  return oauthHarness([], {
    operatorClients: {
      slack_mcp: { client: operator, values: { clientSecret: "operator-slack-secret" } },
    },
    publicOrigin: "https://channels.example.test",
  });
}

function googleHarness() {
  const searchConsole = CODE_PROVIDER_DEFINITION_INPUTS.find(
    (input) => input.key === "google_search_console",
  );
  if (!searchConsole) throw new Error("google_search_console definition is missing.");
  return oauthHarness([searchConsole], {
    operatorClients: {
      google_search_console: {
        client: GOOGLE_OPERATOR,
        values: { clientSecret: "operator-google-secret" },
      },
    },
    platformApps: parsePlatformOAuthAppRegistry(
      JSON.stringify({
        google: {
          authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
          clientAuthentication: "client_secret_post",
          clientId: "configured-client-id",
          redirectUri:
            "https://channels.example.test/public/provider-connections/oauth/callback/google",
          refreshTokenRequired: true,
          tokenEndpoint: "https://oauth2.googleapis.com/token",
        },
      }),
    ),
  });
}

function seedSlackOperatorAttempt(harness: OAuthHarness) {
  seedVendorAttempt(harness, {
    oauthClientId: SLACK_OPERATOR.clientId,
    oauthClientRegistration: "operator",
    oauthIssParameterSupported: false,
    oauthIssuer: "https://slack.example",
    providerApplicationId: undefined,
    providerKey: "slack_mcp",
    requestedResource: SLACK_ENDPOINT,
    requestedScopes: ["chat:write"],
  });
}

function refreshDependencies(harness: OAuthHarness): OAuthRefreshDependencies {
  return {
    ...harness.dependencies,
    claims: { acquire: async () => "acquired" as const, release: async () => undefined },
  };
}

const refreshRequest = {
  ...SCOPE,
  connectionId: CONNECTION_ID,
  expectedGeneration: 3,
  kind: OAUTH_REFRESH_REQUEST_KIND,
  requestedBy: "worker",
} as const;

describe("operator OAuth client: vendor MCP", () => {
  test("exchanges the code with the operator's client and records no provider application", async () => {
    const harness = slackHarness();
    seedSlackOperatorAttempt(harness);
    harness.respond = async () =>
      jsonResponse({ access_token: "access-1", refresh_token: "refresh-1", sub: "U1" });
    const result = await handleOAuthApi(callbackEvent("slack-mcp"), harness.dependencies);
    expect(result.statusCode).toBe(303);
    expect(header(harness.fetches[0]!.init, "authorization")).toBe(
      `Basic ${Buffer.from("operator-slack-client:operator-slack-secret").toString("base64")}`,
    );
    const connection = persistedConnection(harness);
    expect(connection).toMatchObject({
      oauthClientId: "operator-slack-client",
      oauthClientRegistration: "operator",
    });
    expect(connection).not.toHaveProperty("providerApplicationId");
  });

  test("refreshes with the operator's client", async () => {
    const harness = slackHarness();
    seedVendorConnection(harness, {
      data: { externalAccountId: "mcp:attempt", providerKey: "slack_mcp" },
      generation: 3,
      oauthFields: {
        oauthClientId: SLACK_OPERATOR.clientId,
        oauthClientRegistration: "operator",
        oauthIssuer: "https://slack.example",
        oauthResource: SLACK_ENDPOINT,
      },
      refreshToken: "refresh-3",
    });
    harness.respond = async () => jsonResponse({ access_token: "access-4", refresh_token: "r4" });
    const refreshed = await refreshOAuthConnection(
      refreshRequest,
      refreshDependencies(harness),
      "owner",
    );
    expect(refreshed).toMatchObject({ status: "refreshed" });
    expect(header(harness.fetches[0]!.init, "authorization")).toBe(
      `Basic ${Buffer.from("operator-slack-client:operator-slack-secret").toString("base64")}`,
    );
  });

  test("requires reauthorization once the operator replaces the client", async () => {
    const harness = slackHarness({ ...SLACK_OPERATOR, clientId: "rotated-client" });
    seedVendorConnection(harness, {
      data: { providerKey: "slack_mcp" },
      generation: 3,
      oauthFields: {
        oauthClientId: SLACK_OPERATOR.clientId,
        oauthClientRegistration: "operator",
        oauthIssuer: "https://slack.example",
        oauthResource: SLACK_ENDPOINT,
      },
      refreshToken: "refresh-3",
    });
    const refreshed = await refreshOAuthConnection(
      refreshRequest,
      refreshDependencies(harness),
      "owner",
    );
    expect(refreshed.status).toBe("reauthorization_required");
    expect(harness.fetches).toEqual([]);
  });
});

describe("operator OAuth client: platform OAuth", () => {
  test("exchanges the code with the operator's client and records it on the connection", async () => {
    const harness = googleHarness();
    seedVendorAttempt(harness, {
      oauthClientId: GOOGLE_OPERATOR.clientId,
      oauthClientRegistration: "operator",
      oauthIssParameterSupported: undefined,
      oauthIssuer: undefined,
      providerApplicationId: undefined,
      providerKey: "google_search_console",
      requestedResource: undefined,
      requestedScopes: [READONLY_SCOPE],
    });
    harness.respond = async () =>
      jsonResponse({
        access_token: "google-access",
        expires_in: 3599,
        refresh_token: "google-refresh",
        scope: READONLY_SCOPE,
        token_type: "Bearer",
      });
    const result = await handleOAuthApi(callbackEvent("google"), harness.dependencies);
    expect(result.statusCode).toBe(303);
    const body = new URLSearchParams(formBody(harness.fetches[0]!.init));
    expect(body.get("client_id")).toBe("operator-google-client");
    expect(body.get("client_secret")).toBe("operator-google-secret");
    const connection = persistedConnection(harness);
    expect(connection).toMatchObject({
      oauthClientId: "operator-google-client",
      oauthClientRegistration: "operator",
      providerKey: "google_search_console",
    });
    expect(connection).not.toHaveProperty("providerApplicationId");
  });

  test("refreshes with the operator's client", async () => {
    const harness = googleHarness();
    seedVendorConnection(harness, {
      data: {
        authorizationScopes: [READONLY_SCOPE],
        externalAccountId: "google-subject",
        providerKey: "google_search_console",
      },
      generation: 3,
      oauthFields: { oauthClientId: GOOGLE_OPERATOR.clientId, oauthClientRegistration: "operator" },
      refreshToken: "refresh-3",
    });
    harness.respond = async () =>
      jsonResponse({ access_token: "access-5", expires_in: 3599, scope: READONLY_SCOPE });
    const refreshed = await refreshOAuthConnection(
      refreshRequest,
      refreshDependencies(harness),
      "owner",
    );
    expect(refreshed).toMatchObject({ status: "refreshed" });
    const body = new URLSearchParams(formBody(harness.fetches[0]!.init));
    expect(body.get("client_id")).toBe("operator-google-client");
    expect(body.get("client_secret")).toBe("operator-google-secret");
  });
});
