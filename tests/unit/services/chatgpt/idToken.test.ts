import { beforeAll, describe, expect, it } from "vitest";
import { verifyIdToken } from "../../../../src/services/chatgpt/idToken";
import { ISSUER } from "../../../../src/services/chatgpt/oauth";
import { ISSUED_CLIENT_ID, SUBJECT, makeSigner } from "./fakeOpenAI";
import type { Signer } from "./fakeOpenAI";

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const EXPECT = { issuer: ISSUER, audience: ISSUED_CLIENT_ID, nonce: "nonce-1", now: NOW };

let signer: Signer;
let jwks: { keys: JsonWebKey[] };

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: [ISSUED_CLIENT_ID],
    sub: SUBJECT,
    nonce: "nonce-1",
    exp: NOW / 1000 + 3600,
    email: "writer@example.com",
    ...overrides,
  };
}

beforeAll(async () => {
  signer = await makeSigner();
  jwks = { keys: [signer.jwk] };
});

describe("verifyIdToken (P5; RFC-0019 decision 26)", () => {
  it("accepts an RS256 token from a published key and returns its display claims", async () => {
    const result = await verifyIdToken(await signer.sign(claims()), jwks, EXPECT);
    expect(result).toEqual({
      ok: true,
      claims: { sub: SUBJECT, email: "writer@example.com", name: null },
    });
  });

  it("refuses a signature from another key under the same kid", async () => {
    const impostor = await makeSigner("key-1");
    const result = await verifyIdToken(await impostor.sign(claims()), jwks, EXPECT);
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("signature") });
  });

  it("refuses a tampered payload", async () => {
    const [head, , signature] = (await signer.sign(claims())).split(".");
    const [, forgedBody] = (await signer.sign(claims({ sub: "someone-else" }))).split(".");
    const result = await verifyIdToken(`${head}.${forgedBody}.${signature}`, jwks, EXPECT);
    expect(result.ok).toBe(false);
  });

  it("refuses a token issued to another client", async () => {
    const token = await signer.sign(claims({ aud: ["oaiapp_another"] }));
    expect(await verifyIdToken(token, jwks, EXPECT)).toMatchObject({ ok: false });
  });

  it("refuses a token for another attempt's nonce", async () => {
    const token = await signer.sign(claims({ nonce: "nonce-2" }));
    expect(await verifyIdToken(token, jwks, EXPECT)).toMatchObject({ ok: false });
  });

  it("refuses another issuer", async () => {
    const token = await signer.sign(claims({ iss: "https://auth.example.com" }));
    expect(await verifyIdToken(token, jwks, EXPECT)).toMatchObject({ ok: false });
  });

  it("refuses an expired token", async () => {
    const token = await signer.sign(claims({ exp: NOW / 1000 - 1 }));
    expect(await verifyIdToken(token, jwks, EXPECT)).toMatchObject({ ok: false });
  });

  it("refuses a kid the JWKS does not publish, and any alg but RS256", async () => {
    expect(
      await verifyIdToken(await signer.sign(claims(), { kid: "key-9" }), jwks, EXPECT),
    ).toMatchObject({ ok: false });
    expect(
      await verifyIdToken(await signer.sign(claims(), { alg: "none" }), jwks, EXPECT),
    ).toMatchObject({ ok: false });
  });

  it("refuses what is not a JWT", async () => {
    expect(await verifyIdToken("not-a-token", jwks, EXPECT)).toMatchObject({ ok: false });
    expect(await verifyIdToken("a.b.c", jwks, EXPECT)).toMatchObject({ ok: false });
  });
});
