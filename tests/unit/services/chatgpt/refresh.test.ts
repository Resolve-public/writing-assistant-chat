import { describe, expect, it } from "vitest";
import { CHATGPT_SECRET_IDS } from "../../../../src/providers/credentials";
import { RESOURCE } from "../../../../src/services/chatgpt/oauth";
import { ISSUED_CLIENT_ID, TOKEN, makeHarness } from "./fakeOpenAI";
import type { Harness } from "./fakeOpenAI";

async function signedIn(): Promise<Harness> {
  const h = await makeHarness();
  expect(await h.signInNew()).toEqual({ ok: true, state: "ready" });
  h.posts.length = 0;
  return h;
}

/** Seconds past sign-in at which `earliest_refresh_at` falls in the fake (P4: 3600 - 360). */
const REFRESH_AFTER_S = 3240;

function refreshes(h: Harness) {
  return h.posts.filter((post) => post.url === TOKEN && post.fields.grant_type === "refresh_token");
}

describe("bearer() before earliest_refresh_at", () => {
  it("returns the held token without touching the network", async () => {
    const h = await signedIn();
    h.clock.now += (REFRESH_AFTER_S - 1) * 1000;
    expect(await h.account.bearer()).toBe("access-1");
    expect(h.posts).toEqual([]);
  });
});

describe("bearer() after earliest_refresh_at (C7, P4)", () => {
  it("refreshes with the saved client id and resource, no scope, and persists the rotation", async () => {
    const h = await signedIn();
    h.clock.now += REFRESH_AFTER_S * 1000;
    expect(await h.account.bearer()).toBe("access-2");

    expect(refreshes(h).map((post) => post.fields)).toEqual([
      {
        grant_type: "refresh_token",
        client_id: ISSUED_CLIENT_ID,
        refresh_token: "refresh-1",
        resource: RESOURCE,
      },
    ]);
    const stored = h.secrets.json(CHATGPT_SECRET_IDS.tokens);
    expect(stored).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
    // The next call uses the rotated set without refreshing again.
    expect(await h.account.bearer()).toBe("access-2");
    expect(refreshes(h)).toHaveLength(1);
  });

  it("shares one refresh between concurrent callers", async () => {
    const h = await signedIn();
    h.clock.now += REFRESH_AFTER_S * 1000;
    const tokens = await Promise.all([h.account.bearer(), h.account.bearer(), h.account.bearer()]);
    expect(tokens).toEqual(["access-2", "access-2", "access-2"]);
    expect(refreshes(h)).toHaveLength(1);
  });

  it("keeps the refresh token when the response omits one", async () => {
    const h = await signedIn();
    h.clock.now += REFRESH_AFTER_S * 1000;
    h.onRefresh = () => ({ status: 200, json: { access_token: "access-x", expires_in: 3600 } });
    expect(await h.account.bearer()).toBe("access-x");
    expect(h.secrets.json(CHATGPT_SECRET_IDS.tokens)).toMatchObject({
      accessToken: "access-x",
      refreshToken: "refresh-1",
    });
  });
});

describe("refresh failures (SIWC 2250 to 2256; P13)", () => {
  const TERMINAL = [
    "invalid_grant",
    "invalid_refresh_token",
    "token_expired",
    "refresh_token_expired",
    "refresh_token_invalidated",
    "refresh_token_reused",
  ];

  for (const code of TERMINAL) {
    it(`${code} clears the tokens, keeps the registration, and asks to sign in again`, async () => {
      const h = await signedIn();
      h.clock.now += REFRESH_AFTER_S * 1000;
      h.onRefresh = () => ({ status: 400, json: { error: code, error_description: "gone" } });
      await expect(h.account.bearer()).rejects.toMatchObject({
        kind: "access-removed",
        retryable: false,
      });
      expect(h.account.state()).toBe("access-removed");
      expect(h.linked.id).toBe("");
      expect(h.secrets.getSecret(CHATGPT_SECRET_IDS.tokens)).toBe("");
      expect(h.secrets.json(CHATGPT_SECRET_IDS.registration)?.clientId).toBe(ISSUED_CLIENT_ID);
    });
  }

  it("invalid_client is a fault to report, and clears nothing", async () => {
    const h = await signedIn();
    h.clock.now += REFRESH_AFTER_S * 1000;
    h.onRefresh = () => ({ status: 401, json: { error: "invalid_client" } });
    await expect(h.account.bearer()).rejects.toMatchObject({ kind: "invalid-client" });
    expect(h.account.state()).toBe("ready");
  });

  it("a network failure before expiry keeps and uses the held token", async () => {
    const h = await signedIn();
    h.clock.now += REFRESH_AFTER_S * 1000;
    h.onRefresh = () => {
      throw new Error("getaddrinfo ENOTFOUND auth.openai.com");
    };
    expect(await h.account.bearer()).toBe("access-1");
    expect(h.account.state()).toBe("ready");
  });

  it("a 5xx past expiry fails as retryable and clears nothing", async () => {
    const h = await signedIn();
    h.clock.now += 3600 * 1000;
    h.onRefresh = () => ({ status: 503, json: { detail: "unavailable" } });
    await expect(h.account.bearer()).rejects.toMatchObject({
      kind: "unreachable",
      retryable: true,
    });
    expect(h.account.state()).toBe("ready");
  });

  it("a sign-out during an in-flight refresh is not undone by it", async () => {
    const h = await signedIn();
    h.clock.now += REFRESH_AFTER_S * 1000;
    let release: () => void = () => undefined;
    const original = h.onRefresh;
    h.onRefresh = async (fields) => {
      await new Promise<void>((resolve) => (release = resolve));
      return original(fields);
    };
    const pending = h.account.bearer();
    await Promise.resolve();
    await h.account.signOut();
    release();
    await pending;
    expect(h.linked.id).toBe("");
    expect(h.account.state()).toBe("signed-out");
  });
});

describe("bearer() without a usable sign-in", () => {
  it("names the state: signed out, missing on this device, or removed", async () => {
    const h = await makeHarness();
    await expect(h.account.bearer()).rejects.toMatchObject({ kind: "signed-out" });

    h.linked.id = CHATGPT_SECRET_IDS.tokens;
    expect(h.account.state()).toBe("missing");
    await expect(h.account.bearer()).rejects.toMatchObject({ kind: "missing" });

    const s = await signedIn();
    await s.account.markAccessRemoved();
    expect(s.account.state()).toBe("access-removed");
    await expect(s.account.bearer()).rejects.toMatchObject({ kind: "access-removed" });
  });
});
