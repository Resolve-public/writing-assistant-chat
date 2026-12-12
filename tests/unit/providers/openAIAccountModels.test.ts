import { describe, expect, it } from "vitest";
import type { PluginSettings } from "../../../src/shared/types";
import { normalizePluginSettings } from "../../../src/settings/settingsMigration";
import {
  getSelectableCompletionModels,
  getSelectableEmbeddingModels,
} from "../../../src/providers/selectableModels";
import {
  getCatalogCompletionModels,
  getCatalogEmbeddingModels,
} from "../../../src/providers/catalog";
import { resolveCompletionModel } from "../../../src/utils";

/**
 * The `openai` provider's models come from the address it points at once that address has
 * listed them (account model discovery plan, Q1 and Q3): at OpenAI, only the catalog models the
 * key's account has; at a gateway, every id the gateway lists. Before the first listing, or for a
 * list taken from another address, the shipped catalog as before.
 */

const OPENAI = "https://api.openai.com/v1";
const GATEWAY = "https://gateway.example.test/v1";

const catalogCompletion = getCatalogCompletionModels("openai");
const catalogEmbedding = getCatalogEmbeddingModels("openai");
const [kept, dropped] = catalogCompletion;
const [keptEmbedding, droppedEmbedding] = catalogEmbedding;

function settingsWith(mutate: (s: PluginSettings) => void): PluginSettings {
  const settings = normalizePluginSettings(null);
  for (const provider of Object.keys(settings.providerSettings) as Array<
    keyof PluginSettings["providerSettings"]
  >) {
    settings.providerSettings[provider].enabled = false;
  }
  settings.providerSettings.openai.enabled = true;
  mutate(settings);
  return settings;
}

function listed(modelIds: string[], baseUrl = OPENAI): PluginSettings["openAIModelCache"] {
  return { modelIds, baseUrl, discoveredAt: 1_765_000_000_000 };
}

const ids = (models: Array<{ modelId: string }>) => models.map((m) => m.modelId);

describe("OpenAI models before any listing", () => {
  it("are the shipped catalog, for chat and for embeddings", () => {
    const settings = settingsWith(() => undefined);
    expect(ids(getSelectableCompletionModels(settings))).toEqual(ids(catalogCompletion));
    expect(ids(getSelectableEmbeddingModels(settings))).toEqual(ids(catalogEmbedding));
  });

  it("are the catalog even when the address field was cleared", () => {
    // A never-listed cache has a blank address too; the two must not match.
    const settings = settingsWith((s) => {
      s.providerSettings.openai.baseUrl = "";
    });
    expect(ids(getSelectableCompletionModels(settings))).toEqual(ids(catalogCompletion));
  });
});

describe("OpenAI models after the account listed them", () => {
  it("drop a catalog model the account does not have, from chat and from embeddings", () => {
    const settings = settingsWith((s) => {
      s.openAIModelCache = listed([kept.modelId, keptEmbedding.modelId]);
    });
    expect(ids(getSelectableCompletionModels(settings))).toEqual([kept.modelId]);
    expect(ids(getSelectableEmbeddingModels(settings))).toEqual([keptEmbedding.modelId]);
    expect(ids(getSelectableCompletionModels(settings))).not.toContain(dropped.modelId);
    expect(ids(getSelectableEmbeddingModels(settings))).not.toContain(droppedEmbedding.modelId);
  });

  it("keep the catalog's facts for a model the account has", () => {
    const settings = settingsWith((s) => {
      s.openAIModelCache = listed([kept.modelId]);
    });
    expect(getSelectableCompletionModels(settings)).toEqual([kept]);
  });

  it("keep the catalog's order, not the listing's", () => {
    const wanted = catalogCompletion.slice(0, 3);
    const settings = settingsWith((s) => {
      s.openAIModelCache = listed(ids(wanted).reverse());
    });
    expect(ids(getSelectableCompletionModels(settings))).toEqual(ids(wanted));
  });

  it("do not show an account model the catalog lacks", () => {
    const settings = settingsWith((s) => {
      s.openAIModelCache = listed([kept.modelId, "gpt-realtime-invented", "tts-invented"]);
    });
    expect(ids(getSelectableCompletionModels(settings))).toEqual([kept.modelId]);
  });

  it("still show the user's custom models", () => {
    const settings = settingsWith((s) => {
      s.openAIModelCache = listed([kept.modelId]);
      s.customModels.openai = [{ modelId: "gpt-invented-new", name: "New", role: "completion" }];
    });
    expect(ids(getSelectableCompletionModels(settings))).toEqual([
      kept.modelId,
      "gpt-invented-new",
    ]);
  });

  it("resolve a conversation's model that left the list to no model", () => {
    const settings = settingsWith((s) => {
      s.openAIModelCache = listed([kept.modelId]);
    });
    expect(resolveCompletionModel(settings, dropped.id)).toBeNull();
    expect(resolveCompletionModel(settings, kept.id)?.modelId).toBe(kept.modelId);
  });

  it("match the address regardless of case and a trailing slash", () => {
    const settings = settingsWith((s) => {
      s.providerSettings.openai.baseUrl = "HTTPS://api.openai.com/v1/";
      s.openAIModelCache = listed([kept.modelId]);
    });
    expect(ids(getSelectableCompletionModels(settings))).toEqual([kept.modelId]);
  });

  it("contribute nothing while the provider is off", () => {
    const settings = settingsWith((s) => {
      s.providerSettings.openai.enabled = false;
      s.openAIModelCache = listed([kept.modelId]);
    });
    expect(getSelectableCompletionModels(settings)).toEqual([]);
    expect(getSelectableEmbeddingModels(settings)).toEqual([]);
  });
});

describe("an OpenAI list taken from another address", () => {
  it("is not used: the catalog shows, as before any listing", () => {
    const settings = settingsWith((s) => {
      s.providerSettings.openai.baseUrl = OPENAI;
      s.openAIModelCache = listed(["gateway-model"], GATEWAY);
    });
    expect(ids(getSelectableCompletionModels(settings))).toEqual(ids(catalogCompletion));
  });
});

describe("OpenAI models at a gateway that listed them", () => {
  it("are every id it lists, named by id unless the catalog describes it", () => {
    const settings = settingsWith((s) => {
      s.providerSettings.openai.baseUrl = GATEWAY;
      s.openAIModelCache = listed(["house-model-b", kept.modelId, "house-model-a"], GATEWAY);
    });
    const models = getSelectableCompletionModels(settings);
    expect(ids(models)).toEqual(["house-model-b", kept.modelId, "house-model-a"]);
    expect(models.find((m) => m.modelId === kept.modelId)).toEqual(kept);
    expect(models.find((m) => m.modelId === "house-model-a")).toEqual({
      id: "openai:house-model-a",
      name: "house-model-a",
      modelId: "house-model-a",
      provider: "openai",
    });
  });

  it("put a catalog embedding model it lists under embeddings, not chat", () => {
    const settings = settingsWith((s) => {
      s.providerSettings.openai.baseUrl = GATEWAY;
      s.openAIModelCache = listed(["house-model", keptEmbedding.modelId], GATEWAY);
    });
    expect(ids(getSelectableCompletionModels(settings))).toEqual(["house-model"]);
    expect(ids(getSelectableEmbeddingModels(settings))).toEqual([keptEmbedding.modelId]);
  });
});

describe("the saved OpenAI list", () => {
  const load = (openAIModelCache: unknown) =>
    normalizePluginSettings({ openAIModelCache } as unknown as Partial<PluginSettings>)
      .openAIModelCache;
  const never = { modelIds: [], baseUrl: "", discoveredAt: null };

  it("survives a save and load", () => {
    const saved = listed(["gpt-a", "gpt-b"]);
    expect(load(saved)).toEqual(saved);
  });

  it("drops ids that are not text, empty, or repeated", () => {
    expect(load({ ...listed([]), modelIds: ["gpt-a", 7, "", "  ", "gpt-a", null, "gpt-b"] }))
      .toEqual(listed(["gpt-a", "gpt-b"]));
  });

  it("counts as never listed when it has no address, no time or no list", () => {
    expect(load(undefined)).toEqual(never);
    expect(load("garbage")).toEqual(never);
    expect(load({ ...listed(["gpt-a"]), baseUrl: "" })).toEqual(never);
    expect(load({ ...listed(["gpt-a"]), baseUrl: 3 })).toEqual(never);
    expect(load({ ...listed(["gpt-a"]), discoveredAt: null })).toEqual(never);
    expect(load({ ...listed(["gpt-a"]), modelIds: "gpt-a" })).toEqual(never);
  });
});
