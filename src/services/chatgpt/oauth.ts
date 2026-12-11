/**
 * The protocol half of Sign in with ChatGPT, as pure functions: what to send, and
 * what a reply means. No network and no state here; {@link ./ChatGptAccount} runs the
 * flow. Every rule rests on RFC-0019's gate 2 measurements or on OpenAI's Sign in with
 * ChatGPT docs, vendored beside the RFC.
 */

import { bytesToBase64url } from "./idToken";
import type { ChatGptTokens } from "./records";

export const ISSUER = "https://auth.openai.com";
export const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
/** The plan route exists only on the API host, and tokens are minted for it (RFC-0019 gate 2). */
export const RESOURCE = "https://api.openai.com/v1";
export const AGENT_NAME = "Writing Assistant Chat";
export const SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  "chatgpt.tokens.use.direct",
];
/** The port a first registration must use; reauthorization takes any free port. */
export const FIRST_REGISTRATION_PORT = 1455;
export const CALLBACK_PATH = "/auth/callback";
export const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

/** Refresh codes that mean the token set is unusable (Sign in with ChatGPT docs). */
const TERMINAL_REFRESH_CODES = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

export interface DiscoveryDocument {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string | null;
  jwksUri: string;
}

/** The endpoints from OpenID discovery (RFC-0019 gate 2), or null when it is not usable. */
export function parseDiscovery(json: unknown): DiscoveryDocument | null {
  if (typeof json !== "object" || json === null) return null;
  const doc = json as Record<string, unknown>;
  const url = (value: unknown): string | null =>
    typeof value === "string" && value.startsWith("https://") ? value : null;
  const authorizationEndpoint = url(doc.authorization_endpoint);
  const tokenEndpoint = url(doc.token_endpoint);
  const jwksUri = url(doc.jwks_uri);
  if (doc.issuer !== ISSUER || !authorizationEndpoint || !tokenEndpoint || !jwksUri) return null;
  return {
    issuer: ISSUER,
    authorizationEndpoint,
    tokenEndpoint,
    revocationEndpoint: url(doc.revocation_endpoint),
    jwksUri,
  };
}

/** Fresh per attempt: `state`, `nonce` and the PKCE pair. */
export interface AttemptSecrets {
  state: string;
  nonce: string;
  verifier: string;
  challenge: string;
}

export async function newAttemptSecrets(): Promise<AttemptSecrets> {
  const random = (length: number): string =>
    bytesToBase64url(crypto.getRandomValues(new Uint8Array(length)));
  const verifier = random(32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return {
    state: random(16),
    nonce: random(16),
    verifier,
    challenge: bytesToBase64url(new Uint8Array(digest)),
  };
}

export interface AuthorizeRequest {
  authorizationEndpoint: string;
  redirectUri: string;
  hostId: string;
  /** The saved client id on reauthorization; null for a first registration. */
  clientId: string | null;
  /** The held ID token, sent as a hint on reauthorization when one is retained. */
  idTokenHint: string | null;
  /** Ask OpenAI to show the consent screen again, to grant plan usage after a decline. */
  consent: boolean;
  secrets: AttemptSecrets;
}

/**
 * The authorize URL (RFC-0019 gate 2). A URL carrying `id_token_hint` holds a credential, so no
 * caller may log it.
 */
export function buildAuthorizeUrl(request: AuthorizeRequest): string {
  const reauthorizing = request.clientId !== null;
  const params = new URLSearchParams({
    client_id: request.clientId ?? "dynamic_agent_client",
    ...(reauthorizing ? {} : { agent_name_hint: AGENT_NAME }),
    ext_agent_host_id: request.hostId,
    ...(reauthorizing && request.idTokenHint ? { id_token_hint: request.idTokenHint } : {}),
    ...(request.consent ? { prompt: "consent" } : {}),
    response_type: "code",
    redirect_uri: request.redirectUri,
    scope: SCOPES.join(" "),
    resource: RESOURCE,
    state: request.secrets.state,
    nonce: request.secrets.nonce,
    code_challenge_method: "S256",
    code_challenge: request.secrets.challenge,
  });
  return `${request.authorizationEndpoint}?${params.toString()}`;
}

export type CallbackResult =
  | { kind: "code"; code: string; clientId: string }
  | { kind: "denied" }
  | { kind: "rejected"; reason: string };

/**
 * What the browser's callback means (RFC-0019 gate 2; Sign in with ChatGPT docs). Order
 * matters: `state` first, so nothing from a forged callback is acted on, then `iss`, then
 * the error, then the
 * client id. `iss` is not in the docs; gate 2 saw it on every callback, so a mismatch
 * is refused and an absence is tolerated.
 */
export function readCallback(
  query: URLSearchParams,
  expected: { state: string; issuer: string; savedClientId: string | null },
): CallbackResult {
  if (query.get("state") !== expected.state) {
    return { kind: "rejected", reason: "the browser's reply did not match this sign-in attempt" };
  }
  const iss = query.get("iss");
  if (iss !== null && iss !== expected.issuer) {
    return { kind: "rejected", reason: "the browser's reply came from another issuer" };
  }
  const error = query.get("error");
  if (error === "access_denied") return { kind: "denied" };
  if (error) {
    const description = query.get("error_description");
    return { kind: "rejected", reason: description ? `${error}: ${description}` : error };
  }
  const code = query.get("code");
  if (!code) return { kind: "rejected", reason: "the browser's reply carried no code" };

  const returned = query.get("client_id");
  if (expected.savedClientId !== null) {
    if (returned !== null && returned !== expected.savedClientId) {
      return { kind: "rejected", reason: "the browser's reply named another registration" };
    }
    return { kind: "code", code, clientId: expected.savedClientId };
  }
  if (!returned) return { kind: "rejected", reason: "a new registration returned no client id" };
  return { kind: "code", code, clientId: returned };
}

/** The fields of a token response gate 2 measured (RFC-0019 gate 2), or null when unusable. */
export interface TokenResponse {
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  expiresInSeconds: number;
  /** Unix seconds (RFC-0019 gate 2), null when absent. */
  earliestRefreshAt: number | null;
  scopes: string[] | null;
}

export function parseTokenResponse(json: unknown): TokenResponse | null {
  if (typeof json !== "object" || json === null) return null;
  const body = json as Record<string, unknown>;
  if (typeof body.access_token !== "string" || body.access_token.length === 0) return null;
  if (typeof body.expires_in !== "number" || !(body.expires_in > 0)) return null;
  const optionalString = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;
  return {
    accessToken: body.access_token,
    refreshToken: optionalString(body.refresh_token),
    idToken: optionalString(body.id_token),
    expiresInSeconds: body.expires_in,
    earliestRefreshAt:
      typeof body.earliest_refresh_at === "number" ? body.earliest_refresh_at : null,
    scopes: typeof body.scope === "string" ? body.scope.split(" ").filter(Boolean) : null,
  };
}

/**
 * When a request should refresh first: `earliest_refresh_at` when the server sent it,
 * else five minutes before expiry, which is what it measured as (RFC-0019 gate 2: `expires_in`
 * minus 360 s). Never later than expiry.
 */
export function refreshAfter(response: TokenResponse, receivedAt: number): number {
  const expiresAt = receivedAt + response.expiresInSeconds * 1000;
  const advised =
    response.earliestRefreshAt !== null ? response.earliestRefreshAt * 1000 : expiresAt - 300_000;
  return Math.min(advised, expiresAt);
}

/**
 * The token set after a refresh: every field replaced together, keeping the previous
 * refresh token, ID token and scopes only where the response omitted them.
 */
export function rotateTokens(
  previous: ChatGptTokens,
  response: TokenResponse,
  receivedAt: number,
  display: { email: string | null; name: string | null } | null,
): ChatGptTokens {
  return {
    accessToken: response.accessToken,
    refreshToken: response.refreshToken ?? previous.refreshToken,
    idToken: response.idToken ?? previous.idToken,
    expiresAt: receivedAt + response.expiresInSeconds * 1000,
    refreshAfter: refreshAfter(response, receivedAt),
    scopes: response.scopes ?? previous.scopes,
    email: display?.email ?? previous.email,
    name: display?.name ?? previous.name,
  };
}

/** The OAuth error code of a token-endpoint reply, `{ error: "code" }` (RFC-0019 gate 2). */
export function oauthErrorCode(json: unknown): string | null {
  if (typeof json !== "object" || json === null) return null;
  const error = (json as { error?: unknown }).error;
  return typeof error === "string" ? error : null;
}

export function oauthErrorDescription(json: unknown): string | null {
  if (typeof json !== "object" || json === null) return null;
  const description = (json as { error_description?: unknown }).error_description;
  return typeof description === "string" ? description : null;
}

export function isTerminalRefreshCode(code: string | null): boolean {
  return code !== null && TERMINAL_REFRESH_CODES.has(code);
}
