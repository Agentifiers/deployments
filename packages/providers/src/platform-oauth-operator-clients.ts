import { isRecord, requiredText } from "./platform-oauth-config.ts";
import { PROVIDER_KEY_PATTERN, type ProviderDefinition } from "./provider-definition-types.ts";
import { vendorMcpOAuthPins } from "./vendor-mcp-authorization.ts";
import {
  VENDOR_MCP_TOKEN_ENDPOINT_AUTH_METHODS,
  type VendorMcpTokenEndpointAuthMethod,
} from "./vendor-mcp-types.ts";

/**
 * SSM parameter ARN holding the install's operator OAuth clients: a JSON object keyed by
 * provider key. Unset means the install has none.
 */
export const PLATFORM_OAUTH_OPERATOR_CLIENTS_PARAMETER_ARN_ENV =
  "PLATFORM_OAUTH_OPERATOR_CLIENTS_PARAMETER_ARN" as const;

/**
 * An OAuth client the install operator registered with a provider once, used by every
 * environment that has no OAuth app of its own for that provider. The secret stays in the
 * operator's Secrets Manager secret and is read only when a token request needs it.
 */
export interface OperatorOAuthClient {
  readonly clientId: string;
  readonly providerKey: string;
  /** Secrets Manager secret whose JSON string values include `clientSecret`. */
  readonly secretArn?: string;
  /** Vendor MCP token endpoint authentication; platform OAuth takes it from its protocol entry. */
  readonly tokenEndpointAuthMethod?: VendorMcpTokenEndpointAuthMethod;
}

export type OperatorOAuthClients = Readonly<Record<string, OperatorOAuthClient>>;

const SECRET_ARN = /^arn:[^:]+:secretsmanager:[^:]+:\d{12}:secret:.+$/u;

export function parseOperatorOAuthClients(value: string): OperatorOAuthClients {
  let decoded: unknown;
  try {
    decoded = JSON.parse(requiredText(value, "Operator OAuth clients", 400_000));
  } catch (cause) {
    if (cause instanceof SyntaxError)
      throw new Error("Operator OAuth clients are invalid JSON.", { cause });
    throw cause;
  }
  if (!isRecord(decoded)) throw new Error("Operator OAuth clients must be an object.");
  const clients: Record<string, OperatorOAuthClient> = {};
  for (const [providerKey, entry] of Object.entries(decoded)) {
    if (!PROVIDER_KEY_PATTERN.test(providerKey)) {
      throw new Error(`Operator OAuth client key ${providerKey} is not a provider key.`);
    }
    if (!isRecord(entry))
      throw new Error(`Operator OAuth client ${providerKey} must be an object.`);
    const method = entry.tokenEndpointAuthMethod;
    if (
      method !== undefined &&
      !VENDOR_MCP_TOKEN_ENDPOINT_AUTH_METHODS.includes(method as VendorMcpTokenEndpointAuthMethod)
    ) {
      throw new Error(`Operator OAuth client ${providerKey} tokenEndpointAuthMethod is invalid.`);
    }
    const secretArn =
      entry.secretArn === undefined
        ? undefined
        : requiredText(entry.secretArn, `Operator OAuth client ${providerKey} secretArn`, 2_048);
    if (secretArn !== undefined && !SECRET_ARN.test(secretArn)) {
      throw new Error(`Operator OAuth client ${providerKey} secretArn must name a secret.`);
    }
    if ((method === "none") === (secretArn !== undefined)) {
      throw new Error(
        `Operator OAuth client ${providerKey} needs a secretArn exactly when it authenticates with a secret.`,
      );
    }
    clients[providerKey] = Object.freeze({
      clientId: requiredText(
        entry.clientId,
        `Operator OAuth client ${providerKey} clientId`,
        2_048,
      ),
      providerKey,
      ...(secretArn === undefined ? {} : { secretArn }),
      ...(method === undefined
        ? {}
        : { tokenEndpointAuthMethod: method as VendorMcpTokenEndpointAuthMethod }),
    });
  }
  return Object.freeze(clients);
}

/** Reads one operator client by provider key; `undefined` when the install configured none. */
export type OperatorOAuthClientSource = (
  providerKey: string,
) => Promise<OperatorOAuthClient | undefined>;

export function makeOperatorOAuthClientSource(
  parameterArn: string | undefined,
  loadString: (arn: string) => Promise<string>,
): OperatorOAuthClientSource {
  const arn = parameterArn?.trim();
  if (!arn) return async () => undefined;
  return async (providerKey) => parseOperatorOAuthClients(await loadString(arn))[providerKey];
}

/**
 * How a vendor MCP server authenticates the operator client at its token endpoint: the
 * configured method, else the first pinned secret-bearing method. The administration API
 * (authorization begin) and the channel runtime (callback, refresh, revoke) both call this.
 */
export function operatorVendorMcpClientAuthentication(
  definition: ProviderDefinition,
  client: OperatorOAuthClient,
): VendorMcpTokenEndpointAuthMethod {
  const { authorization } = vendorMcpOAuthPins(definition);
  if (!authorization.registrationMethods.includes("pre_registered")) {
    throw new Error(`${definition.displayName} does not accept pre-registered OAuth clients.`);
  }
  const method =
    client.tokenEndpointAuthMethod ??
    authorization.tokenEndpointAuthMethods.find((candidate) => candidate !== "none");
  if (method === undefined || !authorization.tokenEndpointAuthMethods.includes(method)) {
    throw new Error(
      `Operator OAuth client ${client.providerKey} token endpoint authentication is not pinned for ${definition.displayName}.`,
    );
  }
  return method;
}

/** The client's secret values (`clientSecret` plus provider credential fields such as a developer token). */
export async function operatorOAuthClientCredentials(
  client: OperatorOAuthClient,
  loadString: (arn: string) => Promise<string>,
): Promise<Readonly<Record<string, string>>> {
  if (!client.secretArn) return Object.freeze({});
  let decoded: unknown;
  try {
    decoded = JSON.parse(await loadString(client.secretArn));
  } catch (cause) {
    if (cause instanceof SyntaxError) {
      throw new Error(`Operator OAuth client ${client.providerKey} secret is invalid JSON.`, {
        cause,
      });
    }
    throw cause;
  }
  if (!isRecord(decoded) || Object.values(decoded).some((entry) => typeof entry !== "string")) {
    throw new Error(
      `Operator OAuth client ${client.providerKey} secret must be an object of strings.`,
    );
  }
  const values = decoded as Readonly<Record<string, string>>;
  requiredText(values.clientSecret, `Operator OAuth client ${client.providerKey} clientSecret`);
  return Object.freeze({ ...values });
}
