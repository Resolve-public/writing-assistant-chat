import { describe, expect, it } from "vitest";
import { CHATGPT_SECRET_IDS } from "../../../../src/providers/credentials";
import { ISSUER, RESOURCE, SCOPES } from "../../../../src/services/chatgpt/oauth";
import { serializeRecord } from "../../../../src/services/chatgpt/records";
import {
  AUTHORIZE,
  ISSUED_CLIENT_ID,
  SUBJECT,
  TOKEN,
  makeHarness,
  makeSigner,
} from "./fakeOpenAI";
import type { Harness } from "./fakeOpenAI";

function presetRegistration(h: Harness, subject: string | null = SUBJECT): string {
  const hostId = "urn:uuid:11111111-2222-4333-8444-555555555555";
  h.secrets.setSecret(
    CHATGPT_SECRET_IDS.registration,
    serializeRecord({ hostId, clientId: ISSUED_CLIENT_ID, subject }),
  );
  return hostId;
}

describe("ChatGPT sign-in, a new registration (P1 to P3)", () => {
  it("asks for the documented registration on port 1455 and ends ready", async () => {
    const h = await makeHarness();
    const opened = h.browserOpened();
    const outcome = h.account.signIn();
    const url = await opened;

    expect(h.listenedPorts).toEqual([1455]);
    expect(`${url.origin}${url.pathname}`).toBe(AUTHORIZE);
    const sent = url.searchParams;
    expect(sent.get("client_id")).toBe("dynamic_agent_client");
    expect(sent.get("agent_name_hint")).toBe("Writing Assistant Chat");
    expect(sent.get("ext_agent_host_id")).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(sent.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");
    expect(sent.get("scope")).toBe(SCOPES.join(" "));
    expect(sent.get("resource")).toBe(RESOURCE);
    expect(sent.get("response_type")).toBe("code");
    expect(sent.get("code_challenge_method")).toBe("S256");
    expect(sent.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sent.has("id_token_hint")).toBe(false);
    expect(sent.has("prompt")).toBe(false);

    h.deliver({
      code: "code-1",
      state: sent.get("state") ?? "",
      iss: ISSUER,
      client_id: ISSUED_CLIENT_ID,
    });
    expect(await outcome).toMatchObject({ ok: true, state: "ready" });

    const exchange = h.posts.find((post) => post.url === TOKEN);
    expect(exchange?.fields).toMatchObject({
      grant_type: "authorization_code",
      client_id: ISSUED_CLIENT_ID,
      code: "code-1",
      redirect_uri: "http://127.0.0.1:1455/auth/callback",
      resource: RESOURCE,
    });
    expect(exchange?.fields.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);

    expect(h.secrets.json(CHATGPT_SECRET_IDS.registration)).toEqual({
      hostId: sent.get("ext_agent_host_id"),
      clientId: ISSUED_CLIENT_ID,
      subject: SUBJECT,
    });
    expect(h.linked.id).toBe(CHATGPT_SECRET_IDS.tokens);
    expect(h.account.state()).toBe("ready");
    expect(h.account.account()).toEqual({ email: "writer@example.com", name: "Example Writer" });
    expect(h.listenerClosed()).toBe(true);
  });

  it("generates the host id once and keeps it across sign-ins", async () => {
    const h = await makeHarness();
    await h.signInNew();
    const first = h.secrets.json(CHATGPT_SECRET_IDS.registration)?.hostId;
    await h.account.signOut();
    await h.signInNew();
    expect(h.secrets.json(CHATGPT_SECRET_IDS.registration)?.hostId).toBe(first);
    const hosts = h.opened.map((url) => new URL(url).searchParams.get("ext_agent_host_id"));
    expect(hosts).toEqual([first, first]);
  });

  it("stores the host id before the first sign-in finishes, so a retry reuses it", async () => {
    const h = await makeHarness();
    const opened = h.browserOpened();
    const attempt = h.account.signIn();
    const first = (await opened).searchParams.get("ext_agent_host_id");
    h.account.cancelSignIn();
    await attempt;
    expect(h.secrets.json(CHATGPT_SECRET_IDS.registration)).toEqual({
      hostId: first,
      clientId: null,
      subject: null,
    });
    await h.signInNew();
    expect(new URL(h.opened[1]).searchParams.get("ext_agent_host_id")).toBe(first);
  });

  it("refuses a new registration whose callback carries no client id", async () => {
    const h = await makeHarness();
    const opened = h.browserOpened();
    const outcome = h.account.signIn();
    const url = await opened;
    h.deliver({ code: "code-1", state: url.searchParams.get("state") ?? "", iss: ISSUER });
    expect(await outcome).toMatchObject({ ok: false, reason: "failed" });
    expect(h.posts).toEqual([]);
    expect(h.linked.id).toBe("");
  });

  it("names the port when 1455 is taken on a first registration", async () => {
    const h = await makeHarness();
    h.busyPorts.add(1455);
    const outcome = await h.account.signIn();
    expect(outcome).toMatchObject({ ok: false, reason: "port-busy" });
    expect(outcome.ok ? "" : outcome.message).toContain("1455");
    expect(h.opened).toEqual([]);
  });
});

describe("ChatGPT sign-in, reauthorization (P2, P12; SIWC 2661)", () => {
  it("reuses the saved client id on any free port, with no client id in the callback", async () => {
    const h = await makeHarness();
    const hostId = presetRegistration(h);
    const opened = h.browserOpened();
    const outcome = h.account.signIn();
    const url = await opened;

    expect(h.listenedPorts).toEqual([0]);
    expect(url.searchParams.get("client_id")).toBe(ISSUED_CLIENT_ID);
    expect(url.searchParams.get("ext_agent_host_id")).toBe(hostId);
    expect(url.searchParams.has("agent_name_hint")).toBe(false);

    h.deliver({ code: "code-2", state: url.searchParams.get("state") ?? "", iss: ISSUER });
    expect(await outcome).toMatchObject({ ok: true, state: "ready" });
    expect(h.posts[0].fields.client_id).toBe(ISSUED_CLIENT_ID);
  });

  it("rejects a callback naming another client id, before any exchange", async () => {
    const h = await makeHarness();
    presetRegistration(h);
    const opened = h.browserOpened();
    const outcome = h.account.signIn();
    const url = await opened;
    h.deliver({
      code: "code-2",
      state: url.searchParams.get("state") ?? "",
      iss: ISSUER,
      client_id: "oaiapp_someoneelse000000000000000",
    });
    expect(await outcome).toMatchObject({ ok: false, reason: "failed" });
    expect(h.posts).toEqual([]);
    expect(h.secrets.json(CHATGPT_SECRET_IDS.registration)?.clientId).toBe(ISSUED_CLIENT_ID);
  });

  it("rejects a different account than the registration's, writing nothing", async () => {
    const h = await makeHarness();
    presetRegistration(h, "user-subject-two");
    const outcome = await h.signInNew();
    expect(outcome).toMatchObject({ ok: false, reason: "failed" });
    expect(outcome.ok ? "" : outcome.message).toContain("different ChatGPT account");
    expect(h.linked.id).toBe("");
    expect(h.secrets.getSecret(CHATGPT_SECRET_IDS.tokens)).toBeNull();
    expect(h.secrets.json(CHATGPT_SECRET_IDS.registration)?.subject).toBe("user-subject-two");
  });

  it("sends the held ID token as a hint, and prompt=consent when asked", async () => {
    const h = await makeHarness();
    h.grantedScopes = SCOPES.filter((scope) => scope !== "chatgpt.tokens.use.direct");
    expect(await h.signInNew()).toEqual({ ok: true, state: "plan-not-granted" });
    const held = h.secrets.json(CHATGPT_SECRET_IDS.tokens)?.idToken;

    h.grantedScopes = [...SCOPES];
    const opened = h.browserOpened();
    const outcome = h.account.signIn({ consent: true });
    const url = await opened;
    expect(url.searchParams.get("id_token_hint")).toBe(held);
    expect(url.searchParams.get("prompt")).toBe("consent");
    h.deliver({ code: "code-3", state: url.searchParams.get("state") ?? "", iss: ISSUER });
    expect(await outcome).toMatchObject({ ok: true, state: "ready" });
  });
});

describe("ChatGPT sign-in, refused callbacks", () => {
  async function answer(params: (state: string) => Record<string, string>) {
    const h = await makeHarness();
    const opened = h.browserOpened();
    const outcome = h.account.signIn();
    const url = await opened;
    h.deliver(params(url.searchParams.get("state") ?? ""));
    return { h, outcome: await outcome };
  }

  it("rejects a callback whose state does not match, without exchanging", async () => {
    const { h, outcome } = await answer(() => ({
      code: "code-1",
      state: "forged",
      iss: ISSUER,
      client_id: ISSUED_CLIENT_ID,
    }));
    expect(outcome).toMatchObject({ ok: false, reason: "failed" });
    expect(h.posts).toEqual([]);
  });

  it("checks state before acting on an error", async () => {
    const { outcome } = await answer(() => ({ error: "access_denied", state: "forged" }));
    expect(outcome).toMatchObject({ ok: false, reason: "failed" });
  });

  it("rejects a callback from another issuer", async () => {
    const { h, outcome } = await answer((state) => ({
      code: "code-1",
      state,
      iss: "https://auth.example.com",
      client_id: ISSUED_CLIENT_ID,
    }));
    expect(outcome).toMatchObject({ ok: false, reason: "failed" });
    expect(h.posts).toEqual([]);
  });

  it("ends on access_denied without exchanging or linking", async () => {
    const { h, outcome } = await answer((state) => ({
      error: "access_denied",
      state,
      iss: ISSUER,
    }));
    expect(outcome).toMatchObject({ ok: false, reason: "denied" });
    expect(h.posts).toEqual([]);
    expect(h.account.state()).toBe("signed-out");
  });
});

describe("ChatGPT sign-in, the grant and the ID token", () => {
  it("signs in without plan usage when the plan scope is not granted (SIWC 2215)", async () => {
    const h = await makeHarness();
    h.grantedScopes = SCOPES.filter((scope) => scope !== "chatgpt.tokens.use.direct");
    expect(await h.signInNew()).toEqual({ ok: true, state: "plan-not-granted" });
    expect(h.account.state()).toBe("plan-not-granted");
    await expect(h.account.bearer()).rejects.toMatchObject({ kind: "plan-not-granted" });
  });

  it("refuses an ID token signed by a key OpenAI does not publish", async () => {
    const h = await makeHarness();
    const impostor = await makeSigner("key-1");
    h.jwks = () => ({ keys: [impostor.jwk] });
    const outcome = await h.signInNew();
    expect(outcome).toMatchObject({ ok: false, reason: "failed" });
    expect(outcome.ok ? "" : outcome.message).toContain("signature");
    expect(h.linked.id).toBe("");
  });

  it("refuses an ID token minted for another attempt", async () => {
    const h = await makeHarness();
    h.idTokenClaims = { nonce: "another-attempt" };
    expect(await h.signInNew()).toMatchObject({ ok: false, reason: "failed" });
    expect(h.linked.id).toBe("");
  });
});

describe("ChatGPT sign-in, ending early", () => {
  it("cancel closes the listener and leaves the account signed out", async () => {
    const h = await makeHarness();
    const opened = h.browserOpened();
    const outcome = h.account.signIn();
    await opened;
    expect(h.account.state()).toBe("signing-in");
    h.account.cancelSignIn();
    expect(await outcome).toMatchObject({ ok: false, reason: "cancelled" });
    expect(h.listenerClosed()).toBe(true);
    expect(h.account.state()).toBe("signed-out");
  });

  it("a timeout ends the attempt with a message saying so", async () => {
    const h = await makeHarness();
    const opened = h.browserOpened();
    const outcome = h.account.signIn();
    await opened;
    h.timeOut();
    expect(await outcome).toMatchObject({ ok: false, reason: "timed-out" });
    expect(h.account.state()).toBe("signed-out");
  });

  it("refuses a second sign-in while one is open", async () => {
    const h = await makeHarness();
    const opened = h.browserOpened();
    const first = h.account.signIn();
    await opened;
    expect(await h.account.signIn()).toMatchObject({ ok: false, reason: "in-progress" });
    h.account.cancelSignIn();
    await first;
  });
});
