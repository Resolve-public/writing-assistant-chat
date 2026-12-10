import { describe, expect, it } from "vitest";
import { CHATGPT_SECRET_IDS } from "../../../../src/providers/credentials";
import { ISSUED_CLIENT_ID, REVOKE, makeHarness } from "./fakeOpenAI";

describe("sign-out (C8, P14)", () => {
  it("revokes the refresh token, clears the tokens here, and keeps the registration", async () => {
    const h = await makeHarness();
    await h.signInNew();
    expect(await h.account.signOut()).toEqual({ confirmed: true });

    expect(h.posts.filter((post) => post.url === REVOKE).map((post) => post.fields)).toEqual([
      { token: "refresh-1", token_type_hint: "refresh_token", client_id: ISSUED_CLIENT_ID },
    ]);
    expect(h.account.state()).toBe("signed-out");
    expect(h.linked.id).toBe("");
    expect(h.secrets.getSecret(CHATGPT_SECRET_IDS.tokens)).toBe("");
    expect(h.secrets.json(CHATGPT_SECRET_IDS.registration)?.clientId).toBe(ISSUED_CLIENT_ID);
  });

  it("still clears locally when OpenAI refuses the revocation", async () => {
    const h = await makeHarness();
    await h.signInNew();
    h.onRevoke = () => ({ status: 500, json: null });
    expect(await h.account.signOut()).toEqual({ confirmed: false });
    expect(h.account.state()).toBe("signed-out");
    expect(h.linked.id).toBe("");
  });

  it("still clears locally when OpenAI cannot be reached", async () => {
    const h = await makeHarness();
    await h.signInNew();
    h.onRevoke = () => {
      throw new Error("ECONNRESET");
    };
    expect(await h.account.signOut()).toEqual({ confirmed: false });
    expect(h.account.state()).toBe("signed-out");
  });

  it("has nothing to revoke when already signed out", async () => {
    const h = await makeHarness();
    expect(await h.account.signOut()).toEqual({ confirmed: true });
    expect(h.posts).toEqual([]);
  });
});
