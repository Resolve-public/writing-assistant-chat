import { describe, expect, it } from "vitest";
import { parseChatGptModels } from "../../../../src/services/chatgpt/models";
import { SCOPES } from "../../../../src/services/chatgpt/oauth";
import { PLAN_MODELS, makeHarness } from "./fakeOpenAI";

describe("parseChatGptModels (P10, P11)", () => {
  it("keeps listed models with their window, image input and sendable efforts", () => {
    expect(parseChatGptModels(PLAN_MODELS)).toEqual([
      {
        id: "chatgpt:gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        modelId: "gpt-6.1-terra",
        provider: "chatgpt",
        contextWindowSize: 272000,
        vision: true,
        reasoningEfforts: ["low", "max"],
      },
      {
        id: "chatgpt:gpt-6-luna",
        name: "GPT-6-Luna",
        modelId: "gpt-6-luna",
        provider: "chatgpt",
        contextWindowSize: 500000,
        vision: false,
        reasoningEfforts: ["medium"],
      },
    ]);
  });

  it("never offers ultra, which names delegation the plugin's loop does not do", () => {
    const efforts = parseChatGptModels(PLAN_MODELS)?.flatMap((row) => row.reasoningEfforts ?? []);
    expect(efforts).not.toContain("ultra");
  });

  it("is null for the API's { data } shape, so held rows are not replaced by nothing", () => {
    expect(parseChatGptModels({ data: [{ id: "gpt-6.1-terra" }] })).toBeNull();
    expect(parseChatGptModels(null)).toBeNull();
  });

  it("skips entries without a slug and duplicates", () => {
    const rows = parseChatGptModels({
      models: [
        { visibility: "list" },
        { slug: "a", visibility: "list" },
        { slug: "a", visibility: "list" },
      ],
    });
    expect(rows?.map((row) => row.modelId)).toEqual(["a"]);
  });
});

describe("the account's discovery (C10)", () => {
  it("lists the plan's models with the bearer right after sign-in", async () => {
    const h = await makeHarness();
    let sentAuth: string | undefined;
    h.onModels = (headers) => {
      sentAuth = headers?.Authorization;
      return { status: 200, json: PLAN_MODELS };
    };
    await h.signInNew();
    expect(sentAuth).toBe("Bearer access-1");
    expect(h.rows.map((row) => row.modelId)).toEqual(["gpt-6.1-terra", "gpt-6-luna"]);
  });

  it("reports a failed listing in the sign-in outcome, without failing the sign-in", async () => {
    const h = await makeHarness();
    h.onModels = () => ({ status: 401, json: { detail: "Unauthorized" } });
    const outcome = await h.signInNew();
    expect(outcome).toMatchObject({ ok: true, state: "ready", models: { ok: false } });
    expect(h.account.state()).toBe("ready");
  });

  it("keeps the held rows when the list cannot be read", async () => {
    const h = await makeHarness();
    await h.signInNew();
    const held = h.rows;
    h.onModels = () => ({ status: 500, json: null });
    expect(await h.account.refreshModels()).toMatchObject({ ok: false });
    expect(h.rows).toBe(held);
  });

  it("does not list models for a sign-in without plan usage", async () => {
    const h = await makeHarness();
    h.grantedScopes = SCOPES.filter((scope) => scope !== "chatgpt.tokens.use.direct");
    await h.signInNew();
    expect(h.rows).toEqual([]);
  });

  it("answers request facts from the row: no sampling, the row's efforts", async () => {
    const h = await makeHarness();
    await h.signInNew();
    expect(h.account.requestFacts("gpt-6.1-terra")).toEqual({
      sampling: false,
      reasoningEfforts: ["low", "max"],
    });
    expect(h.account.requestFacts("gpt-unknown")).toBeNull();
  });
});

describe("credentialState mirrors bearer() (C5)", () => {
  it("is ok exactly when a request can get a token without the user signing in", async () => {
    const h = await makeHarness();
    const probe = async () => ({
      state: h.account.credentialState(),
      token: await h.account.bearer().then(
        () => true,
        () => false,
      ),
    });

    expect(await probe()).toEqual({ state: "unlinked", token: false });

    h.grantedScopes = SCOPES.filter((scope) => scope !== "chatgpt.tokens.use.direct");
    await h.signInNew();
    expect(await probe()).toEqual({ state: "unlinked", token: false });

    h.grantedScopes = [...SCOPES];
    await h.signInNew();
    expect(await probe()).toEqual({ state: "ok", token: true });

    h.secrets.values.delete("writing-assistant-chat-chatgpt");
    expect(await probe()).toEqual({ state: "missing", token: false });
  });
});
