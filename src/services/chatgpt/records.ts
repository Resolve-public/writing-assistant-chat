/**
 * The ChatGPT account's two secret records (RFC-0019 decisions 5, 16 and 24).
 *
 * Both live in Obsidian's secret storage as JSON strings, never in `data.json`. A record
 * that does not parse or does not validate reads as absent, never as an error: the user
 * can edit or delete a secret in the Keychain tab at any moment, and the account must
 * degrade to "sign in again", not throw.
 */

/** Who this vault is to OpenAI. Survives sign-out and Remove access (RFC-0019 gate 2). */
export interface ChatGptRegistration {
  /** `urn:uuid:` UUIDv4, generated once before the first sign-in. */
  hostId: string;
  /** The issued client id (`oaiapp_...`), null until the first sign-in completes. */
  clientId: string | null;
  /** The ID token subject the registration belongs to, null until then. */
  subject: string | null;
}

/** The signed-in token set. Cleared on sign-out and on a terminal refresh or request error. */
export interface ChatGptTokens {
  accessToken: string;
  refreshToken: string;
  idToken: string;
  /** Epoch ms after which the access token is refused. */
  expiresAt: number;
  /** Epoch ms after which a request refreshes first (`earliest_refresh_at`, RFC-0019 gate 2). */
  refreshAfter: number;
  /** Scopes the token response granted. */
  scopes: string[];
  /** Display facts from the ID token, for the Providers card only. */
  email: string | null;
  name: string | null;
}

/** The scope that lets requests bill the user's ChatGPT plan (Sign in with ChatGPT docs). */
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";

export function newRegistration(uuid: string): ChatGptRegistration {
  return { hostId: `urn:uuid:${uuid}`, clientId: null, subject: null };
}

export function parseRegistration(raw: string | null): ChatGptRegistration | null {
  const record = parseObject(raw);
  if (!record) return null;
  if (typeof record.hostId !== "string" || !record.hostId.startsWith("urn:uuid:")) return null;
  const clientId = nullableString(record.clientId);
  const subject = nullableString(record.subject);
  if (clientId === undefined || subject === undefined) return null;
  return { hostId: record.hostId, clientId, subject };
}

export function parseTokens(raw: string | null): ChatGptTokens | null {
  const record = parseObject(raw);
  if (!record) return null;
  const { accessToken, refreshToken, idToken, expiresAt, refreshAfter, scopes } = record;
  if (!nonEmpty(accessToken) || !nonEmpty(refreshToken) || !nonEmpty(idToken)) return null;
  if (!Number.isFinite(expiresAt) || !Number.isFinite(refreshAfter)) return null;
  if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string")) return null;
  const email = nullableString(record.email);
  const name = nullableString(record.name);
  if (email === undefined || name === undefined) return null;
  return {
    accessToken,
    refreshToken,
    idToken,
    expiresAt: expiresAt as number,
    refreshAfter: refreshAfter as number,
    scopes,
    email,
    name,
  };
}

export function serializeRecord(record: ChatGptRegistration | ChatGptTokens): string {
  return JSON.stringify(record);
}

export function hasPlanScope(tokens: ChatGptTokens): boolean {
  return tokens.scopes.includes(PLAN_SCOPE);
}

function parseObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** A string, null for an absent or null field, undefined for anything else (invalid). */
function nullableString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : undefined;
}
