import { describe, expect, it } from "vitest";
import {
  newRegistration,
  parseRegistration,
  parseTokens,
  serializeRecord,
} from "../../../../src/services/chatgpt/records";
import type { ChatGptTokens } from "../../../../src/services/chatgpt/records";

const TOKENS: ChatGptTokens = {
  accessToken: "access-1",
  refreshToken: "refresh-1",
  idToken: "id-1",
  expiresAt: 2_000,
  refreshAfter: 1_000,
  scopes: ["openid", "chatgpt.tokens.use.direct"],
  email: "writer@example.com",
  name: null,
};

describe("ChatGPT secret records (C4)", () => {
  it("round-trips both records", () => {
    const registration = {
      ...newRegistration("0f0e0d0c-0b0a-4908-8706-050403020100"),
      clientId: "oaiapp_x",
      subject: "s",
    };
    expect(parseRegistration(serializeRecord(registration))).toEqual(registration);
    expect(parseTokens(serializeRecord(TOKENS))).toEqual(TOKENS);
  });

  it("makes a urn:uuid host id with nothing issued yet", () => {
    expect(newRegistration("0f0e0d0c-0b0a-4908-8706-050403020100")).toEqual({
      hostId: "urn:uuid:0f0e0d0c-0b0a-4908-8706-050403020100",
      clientId: null,
      subject: null,
    });
  });

  it("reads anything malformed as absent, never throwing", () => {
    const cases: Array<string | null> = [
      null,
      "",
      "not json",
      "[]",
      "42",
      JSON.stringify({ ...TOKENS, accessToken: "" }),
      JSON.stringify({ ...TOKENS, refreshToken: 7 }),
      JSON.stringify({ ...TOKENS, expiresAt: "soon" }),
      JSON.stringify({ ...TOKENS, scopes: "openid" }),
      JSON.stringify({ ...TOKENS, scopes: [1] }),
      JSON.stringify({ ...TOKENS, email: 3 }),
    ];
    for (const raw of cases) expect(parseTokens(raw)).toBeNull();

    expect(parseRegistration(JSON.stringify({ hostId: "plain", clientId: null }))).toBeNull();
    expect(parseRegistration(JSON.stringify({ hostId: "urn:uuid:x", clientId: 5 }))).toBeNull();
    expect(parseRegistration("{")).toBeNull();
  });
});
