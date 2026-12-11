import { describe, it, expect } from "vitest";
import type { PluginSettings } from "../../../src/shared/types";
import { normalizePluginSettings } from "../../../src/settings/settingsMigration";
import { modelKey, parseModelKey } from "../../../src/shared/modelKeys";

/**
 * Provider enablement + model-identity migration (providers-tab rework).
 *
 * Legacy saved blobs carry `completionModels` / `embeddingModels` arrays with
 * synthetic profile ids. The migration derives per-provider `enabled` flags,
 * seeds the LM Studio last-seen cache and cloud custom-model lists from those
 * rows, records id aliases (old synthetic id -> composed `provider:modelId`
 * key), and rewrites stored pointers (RAG / knowledge graph / chat history
 * metas) onto the composed keys.
 */

const LEGACY_LM_ROW = {
  id: "model-1",
  name: "Llama 3",
  modelId: "llama-3-8b",
  provider: "lmstudio" as const,
  contextWindowSize: 8192,
  trainedForToolUse: true,
};

const LEGACY_ANTHROPIC_ROW = {
  id: "model-2",
  name: "My Sonnet",
  modelId: "claude-sonnet-4-6",
  provider: "anthropic" as const,
};

const LEGACY_CUSTOM_ANTHROPIC_ROW = {
  id: "model-3",
  name: "Fine-tune",
  modelId: "claude-custom-ft-123",
  provider: "anthropic" as const,
};

const LEGACY_EMBEDDING_ROW = {
  id: "embedding-1",
  name: "Nomic",
  modelId: "nomic-embed-text-v1.5",
  provider: "lmstudio" as const,
};

function legacyBlob(overrides: Record<string, unknown> = {}): Partial<PluginSettings> {
  return {
    completionModels: [LEGACY_LM_ROW, LEGACY_ANTHROPIC_ROW, LEGACY_CUSTOM_ANTHROPIC_ROW],
    embeddingModels: [LEGACY_EMBEDDING_ROW],
    ...overrides,
  } as unknown as Partial<PluginSettings>;
}

describe("modelKey helpers", () => {
  it("round-trips provider + modelId", () => {
    const key = modelKey("lmstudio", "llama-3-8b");
    expect(key).toBe("lmstudio:llama-3-8b");
    expect(parseModelKey(key)).toEqual({ provider: "lmstudio", modelId: "llama-3-8b" });
  });

  it("rejects keys without a valid provider prefix", () => {
    expect(parseModelKey("model-1")).toBeNull();
    expect(parseModelKey("completion:llama-3-8b")).toBeNull();
    expect(parseModelKey("anthropic:")).toBeNull();
  });
});

describe("provider enabled flag", () => {
  it("enables only the local provider on a fresh install", () => {
    const settings = normalizePluginSettings(null);
    expect(settings.providerSettings.lmstudio.enabled).toBe(true);
    // Cloud providers stay off until the user opts in: keyed clouds need a key,
    // keyless Claude Code needs the privacy disclaimer accepted.
    expect(settings.providerSettings.claudecode.enabled).toBe(false);
    expect(settings.providerSettings.anthropic.enabled).toBe(false);
    expect(settings.providerSettings.openai.enabled).toBe(false);
  });

  it("forces Claude Code off when a stale enabled=true has no disclaimer acceptance", () => {
    // The old default shipped Claude Code enabled; without the privacy
    // acknowledgement that saved flag must not keep a cloud provider on.
    const settings = normalizePluginSettings({
      apiKeysDisclaimerAccepted: false,
      providerSettings: {
        claudecode: { enabled: true, claudePath: "" },
      },
    } as unknown as Partial<PluginSettings>);
    expect(settings.providerSettings.claudecode.enabled).toBe(false);
  });

  it("keeps Claude Code enabled once the disclaimer is accepted", () => {
    const settings = normalizePluginSettings({
      apiKeysDisclaimerAccepted: true,
      providerSettings: {
        claudecode: { enabled: true, claudePath: "" },
      },
    } as unknown as Partial<PluginSettings>);
    expect(settings.providerSettings.claudecode.enabled).toBe(true);
  });

  it("does not silently enable Claude Code just because the disclaimer was accepted", () => {
    // Acceptance unlocks the toggle; it does not flip a provider on by itself.
    const settings = normalizePluginSettings({
      apiKeysDisclaimerAccepted: true,
    } as unknown as Partial<PluginSettings>);
    expect(settings.providerSettings.claudecode.enabled).toBe(false);
  });

  it("enables a keyed provider on upgrade when a key is stored", () => {
    const settings = normalizePluginSettings({
      providerSettings: {
        anthropic: { apiKey: "sk-ant-xxx" },
      },
    } as unknown as Partial<PluginSettings>);
    expect(settings.providerSettings.anthropic.enabled).toBe(true);
    expect(settings.providerSettings.openai.enabled).toBe(false);
  });

  it("clamps a saved enabled=true on a keyed provider without a key", () => {
    const settings = normalizePluginSettings({
      providerSettings: {
        anthropic: { apiKey: "", enabled: true },
      },
    } as unknown as Partial<PluginSettings>);
    expect(settings.providerSettings.anthropic.enabled).toBe(false);
  });

  it("respects a saved enabled=false even when a key exists", () => {
    const settings = normalizePluginSettings({
      providerSettings: {
        anthropic: { apiKey: "sk-ant-xxx", enabled: false },
      },
    } as unknown as Partial<PluginSettings>);
    expect(settings.providerSettings.anthropic.enabled).toBe(false);
  });
});

/**
 * Credentials live in Obsidian's secret storage and `data.json` holds only an id
 * (ADR-0039). Enablement therefore gates on "a credential is linked", which
 * deliberately does not mean "the secret resolves": normalization stays pure and
 * ignorant of secret storage, and the runtime gates on resolution instead.
 */
describe("enablement gates on a linked credential, not a stored key", () => {
  it("carries a linked secret id through and enables the provider", () => {
    const settings = normalizePluginSettings({
      providerSettings: {
        anthropic: { apiKeySecretId: "writing-assistant-chat-anthropic" },
      },
    } as unknown as Partial<PluginSettings>);
    expect(settings.providerSettings.anthropic.apiKeySecretId).toBe(
      "writing-assistant-chat-anthropic",
    );
    expect(settings.providerSettings.anthropic.enabled).toBe(true);
  });

  it("clamps a keyed provider off when no id is linked", () => {
    const settings = normalizePluginSettings({
      providerSettings: {
        openai: { apiKeySecretId: "", enabled: true },
      },
    } as unknown as Partial<PluginSettings>);
    expect(settings.providerSettings.openai.enabled).toBe(false);
  });

  it("keeps a provider enabled when only plaintext survived a failed migration", () => {
    // The fail-closed path. Without counting the legacy field, a provider whose key
    // still works through the session overlay would be force-disabled at load, which
    // is the opposite of what the failure preserved it for.
    const settings = normalizePluginSettings({
      providerSettings: {
        anthropic: { apiKey: "sk-ant-xxx", enabled: true },
      },
    } as unknown as Partial<PluginSettings>);
    expect(settings.providerSettings.anthropic.enabled).toBe(true);
  });

  it("never carries a plaintext key onto the live settings object", () => {
    // Normalization builds a fresh object holding only known fields, and `apiKey` is
    // no longer one of them, so a legacy blob cannot leak a credential into memory
    // under a name any consumer might still read.
    const settings = normalizePluginSettings({
      providerSettings: {
        anthropic: { apiKey: "sk-ant-xxx" },
        openai: { apiKey: "sk-xxx" },
      },
    } as unknown as Partial<PluginSettings>);
    expect(Object.hasOwn(settings.providerSettings.anthropic, "apiKey")).toBe(false);
    expect(Object.hasOwn(settings.providerSettings.openai, "apiKey")).toBe(false);
  });
});

describe("legacy model-row migration", () => {
  it("seeds the LM Studio last-seen cache from legacy rows (identity only, no caps)", () => {
    const settings = normalizePluginSettings(legacyBlob());
    expect(settings.lmStudioModelCache.completion).toEqual([
      {
        id: "lmstudio:llama-3-8b",
        name: "Llama 3",
        modelId: "llama-3-8b",
        provider: "lmstudio",
      },
    ]);
    expect(settings.lmStudioModelCache.embedding).toEqual([
      {
        id: "lmstudio:nomic-embed-text-v1.5",
        name: "Nomic",
        modelId: "nomic-embed-text-v1.5",
        provider: "lmstudio",
      },
    ]);
  });

  it("seeds customModels from cloud rows whose modelId is not in the curated catalog", () => {
    const settings = normalizePluginSettings(legacyBlob());
    const custom = settings.customModels.anthropic ?? [];
    // claude-sonnet-4-6 is in the shipped catalog; the fine-tune id is not.
    expect(custom).toEqual([
      { modelId: "claude-custom-ft-123", name: "Fine-tune", role: "completion" },
    ]);
  });

  it("records aliases from every legacy row id to its composed key", () => {
    const settings = normalizePluginSettings(legacyBlob());
    expect(settings.modelIdAliases["model-1"]).toBe("lmstudio:llama-3-8b");
    expect(settings.modelIdAliases["model-2"]).toBe("anthropic:claude-sonnet-4-6");
    expect(settings.modelIdAliases["embedding-1"]).toBe("lmstudio:nomic-embed-text-v1.5");
  });

  it("rewrites RAG, knowledge-graph, and chat-history pointers onto composed keys", () => {
    const settings = normalizePluginSettings(
      legacyBlob({
        rag: { activeEmbeddingModelId: "embedding-1" },
        knowledgeGraph: {
          activeCompletionModelId: "model-1",
          activeEmbeddingModelId: "embedding-1",
        },
        chatHistory: {
          conversations: [
            {
              id: "c1",
              title: "t",
              createdAt: 1,
              updatedAt: 1,
              modelId: "model-2",
              modelName: "My Sonnet",
              messageCount: 0,
            },
          ],
          activeConversationId: "c1",
        },
      }),
    );
    expect(settings.rag.activeEmbeddingModelId).toBe("lmstudio:nomic-embed-text-v1.5");
    expect(settings.knowledgeGraph.activeCompletionModelId).toBe("lmstudio:llama-3-8b");
    expect(settings.knowledgeGraph.activeEmbeddingModelId).toBe("lmstudio:nomic-embed-text-v1.5");
    expect(settings.chatHistory.conversations[0].modelId).toBe("anthropic:claude-sonnet-4-6");
  });

  it("keeps already-migrated data stable (idempotent second pass)", () => {
    const first = normalizePluginSettings(legacyBlob());
    const second = normalizePluginSettings(JSON.parse(JSON.stringify(first)));
    expect(second.lmStudioModelCache).toEqual(first.lmStudioModelCache);
    expect(second.customModels).toEqual(first.customModels);
    expect(second.modelIdAliases).toEqual(first.modelIdAliases);
    expect(second.providerSettings).toEqual(first.providerSettings);
  });
});
