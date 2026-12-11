import { describe, expect, it } from "vitest";
import type { CompletionModel, PluginSettings } from "../../../src/shared/types";
import { normalizePluginSettings } from "../../../src/settings/settingsMigration";
import {
  getSelectableCompletionModels,
  getSelectableEmbeddingModels,
  providerEmbeddingModels,
} from "../../../src/providers/selectableModels";
import { resolveReasoningLevels } from "../../../src/providers/reasoningLevels";
import { getCatalogCompletionModels } from "../../../src/providers/catalog";

const TERRA_ROW = {
  id: "chatgpt:gpt-6.1-terra",
  name: "GPT-6.1 Terra",
  modelId: "gpt-6.1-terra",
  provider: "chatgpt",
  contextWindowSize: 272000,
  vision: true,
  reasoningEfforts: ["low", "max"],
};

function load(saved: Record<string, unknown>): PluginSettings {
  return normalizePluginSettings(saved as Partial<PluginSettings>);
}

describe("chatgpt provider settings (C4)", () => {
  it("is off and unlinked by default", () => {
    const settings = load({});
    expect(settings.providerSettings.chatgpt).toEqual({ enabled: false, credentialSecretId: "" });
    expect(settings.chatGptModelCache).toEqual({ completion: [], discoveredAt: null });
  });

  it("never enables without a linked sign-in, whatever was saved", () => {
    const settings = load({
      apiKeysDisclaimerAccepted: true,
      providerSettings: { chatgpt: { enabled: true, credentialSecretId: "" } },
    });
    expect(settings.providerSettings.chatgpt.enabled).toBe(false);
  });

  it("keeps a linked sign-in's saved flag", () => {
    const linked = { credentialSecretId: "writing-assistant-chat-chatgpt" };
    expect(
      load({ providerSettings: { chatgpt: { enabled: true, ...linked } } }).providerSettings
        .chatgpt,
    ).toEqual({ enabled: true, ...linked });
    expect(
      load({ providerSettings: { chatgpt: { enabled: false, ...linked } } }).providerSettings
        .chatgpt.enabled,
    ).toBe(false);
  });

  it("writes no credential field, only the linkage", () => {
    const settings = load({
      providerSettings: {
        chatgpt: { enabled: true, credentialSecretId: "id", accessToken: "leaked", email: "x" },
      },
    });
    expect(Object.keys(settings.providerSettings.chatgpt).sort()).toEqual([
      "credentialSecretId",
      "enabled",
    ]);
  });
});

describe("chatGptModelCache rows keep last-seen capabilities (C10, Q1)", () => {
  it("round-trips a row's window, vision and efforts", () => {
    const settings = load({
      chatGptModelCache: { completion: [TERRA_ROW], discoveredAt: 1_000 },
    });
    expect(settings.chatGptModelCache).toEqual({ completion: [TERRA_ROW], discoveredAt: 1_000 });
  });

  it("drops a malformed capability without dropping the row", () => {
    const settings = load({
      chatGptModelCache: {
        completion: [
          {
            ...TERRA_ROW,
            contextWindowSize: "big",
            vision: "yes",
            reasoningEfforts: ["ultra", "low"],
          },
        ],
        discoveredAt: null,
      },
    });
    expect(settings.chatGptModelCache.completion).toEqual([
      {
        id: "chatgpt:gpt-6.1-terra",
        name: "GPT-6.1 Terra",
        modelId: "gpt-6.1-terra",
        provider: "chatgpt",
        reasoningEfforts: ["low"],
      },
    ]);
  });

  it("still strips capabilities from LM Studio's rows (M8 kept LM Studio as it was)", () => {
    const settings = load({
      lmStudioModelCache: {
        completion: [{ modelId: "llama", name: "Llama", contextWindowSize: 8192, vision: true }],
        embedding: [],
        discoveredAt: 1,
      },
    });
    expect(settings.lmStudioModelCache.completion).toEqual([
      { id: "lmstudio:llama", name: "Llama", modelId: "llama", provider: "lmstudio" },
    ]);
  });
});

describe("selection and reasoning levels", () => {
  const enabled = () =>
    load({
      providerSettings: {
        chatgpt: { enabled: true, credentialSecretId: "writing-assistant-chat-chatgpt" },
      },
      chatGptModelCache: { completion: [TERRA_ROW], discoveredAt: 1 },
    });

  it("offers the discovered rows when enabled, and no embedding models", () => {
    const settings = enabled();
    expect(
      getSelectableCompletionModels(settings).filter((m) => m.provider === "chatgpt"),
    ).toEqual([TERRA_ROW]);
    // Enabling the plan adds no embedding model of any provider's.
    const disabled = load({});
    expect(getSelectableEmbeddingModels(settings)).toEqual(getSelectableEmbeddingModels(disabled));
    expect(providerEmbeddingModels(settings, "chatgpt")).toEqual([]);
  });

  it("offers nothing when disabled", () => {
    const settings = load({ chatGptModelCache: { completion: [TERRA_ROW], discoveredAt: 1 } });
    expect(getSelectableCompletionModels(settings).some((m) => m.provider === "chatgpt")).toBe(
      false,
    );
  });

  it("reads a plan model's levels from its row, never from an id-keyed capability (N2)", () => {
    const row = enabled().chatGptModelCache.completion[0];
    const collidingDiscovery = {
      getReasoningCapability: () => ({ allowedOptions: ["off" as const], default: "off" as const }),
    };
    expect(resolveReasoningLevels(row, collidingDiscovery)).toEqual(["low", "max"]);
  });

  it("leaves the API-key provider's levels for the same slug to its catalog", () => {
    const api = getCatalogCompletionModels("openai").find(
      (m) => (m.reasoningEfforts?.length ?? 0) > 1,
    );
    expect(api).toBeDefined();
    if (!api) return;
    const planTwin: CompletionModel = {
      ...TERRA_ROW,
      id: `chatgpt:${api.modelId}`,
      modelId: api.modelId,
      provider: "chatgpt",
      reasoningEfforts: ["low"],
    };
    expect(resolveReasoningLevels(planTwin)).toEqual(["low"]);
    expect(resolveReasoningLevels(api)).not.toEqual(["low"]);
  });
});
