/**
 * ID token verification with WebCrypto alone, no JWT library (RFC-0019 decision 26).
 *
 * Gate 2 measured the tokens OpenAI issues: RS256, the `kid` present in the discovery
 * JWKS, issuer, audience and nonce as requested (RFC-0019 gate 2). Only RS256 is accepted; a token
 * signed any other way is refused rather than verified by a path no measurement covers.
 */

export interface IdTokenClaims {
  sub: string;
  email: string | null;
  name: string | null;
}

export interface IdTokenExpectation {
  issuer: string;
  /** The issued client id. */
  audience: string;
  nonce: string;
  /** Epoch ms. */
  now: number;
}

export type IdTokenResult = { ok: true; claims: IdTokenClaims } | { ok: false; reason: string };

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

export async function verifyIdToken(
  token: string,
  jwks: unknown,
  expect: IdTokenExpectation,
): Promise<IdTokenResult> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "the ID token is not a JWT" };
  const [headerPart, payloadPart, signaturePart] = parts;

  const header = decodeJsonPart(headerPart);
  const claims = decodeJsonPart(payloadPart);
  if (!header || !claims) return { ok: false, reason: "the ID token does not decode" };
  if (header.alg !== "RS256") return { ok: false, reason: "the ID token is not RS256-signed" };

  const jwk = findKey(jwks, header.kid);
  if (!jwk) return { ok: false, reason: "the ID token's signing key is not published" };

  let signatureValid = false;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, RS256, false, ["verify"]);
    signatureValid = await crypto.subtle.verify(
      RS256,
      key,
      base64urlToBytes(signaturePart),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) return { ok: false, reason: "the ID token's signature does not verify" };

  if (claims.iss !== expect.issuer) return { ok: false, reason: "the ID token has another issuer" };
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(expect.audience)) {
    return { ok: false, reason: "the ID token was issued to another client" };
  }
  if (claims.nonce !== expect.nonce) {
    return { ok: false, reason: "the ID token belongs to another sign-in attempt" };
  }
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= expect.now) {
    return { ok: false, reason: "the ID token has expired" };
  }
  if (typeof claims.sub !== "string" || claims.sub.length === 0) {
    return { ok: false, reason: "the ID token names no account" };
  }
  return { ok: true, claims: displayClaims(claims, claims.sub) };
}

/**
 * Display facts from a token the caller already trusts (one the token endpoint just
 * returned over TLS on refresh). Never used to decide anything.
 */
export function readDisplayClaims(token: string): Pick<IdTokenClaims, "email" | "name"> | null {
  const claims = decodeJsonPart(token.split(".")[1] ?? "");
  if (!claims) return null;
  const { email, name } = displayClaims(claims, "");
  return { email, name };
}

function displayClaims(claims: Record<string, unknown>, sub: string): IdTokenClaims {
  return {
    sub,
    email: typeof claims.email === "string" ? claims.email : null,
    name: typeof claims.name === "string" ? claims.name : null,
  };
}

function findKey(jwks: unknown, kid: unknown): JsonWebKey | null {
  if (typeof jwks !== "object" || jwks === null) return null;
  const keys = (jwks as { keys?: unknown }).keys;
  if (!Array.isArray(keys)) return null;
  for (const key of keys as unknown[]) {
    if (typeof key === "object" && key !== null && (key as { kid?: unknown }).kid === kid) {
      return key;
    }
  }
  return null;
}

function decodeJsonPart(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(base64urlToBytes(part)));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function base64urlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
