import type { App } from "obsidian";
import { describe, expect, it } from "vitest";
import { prepareApiMessages } from "../../../../src/chat/finalization/prepareApiMessages";
import type { ChatSessionStore } from "../../../../src/chat/conversation/ChatSessionStore";
import { DEFAULT_SETTINGS } from "../../../../src/constants";
import { MemoryService } from "../../../../src/memory/MemoryService";
import type { RagService } from "../../../../src/rag";
import type { RagAvailability } from "../../../../src/rag/ragService";
import type {
  ApprovalPosture,
  PluginSettings,
  ProviderOption,
} from "../../../../src/shared/types";
import { ASK_USER_SYSTEM_GUIDANCE } from "../../../../src/tools/ask/systemPrompt";
import { DEFAULT_VAULT_OP_POLICY, type VaultOpPolicy } from "../../../../src/vault-ops/gateway";

const DENY_ALL: VaultOpPolicy = {
  ...DEFAULT_VAULT_OP_POLICY,
  create: "deny",
  overwrite: "deny",
  move: "deny",
  trash: "deny",
  createDir: "deny",
  edit: "deny",
  memory: "deny",
};

function app(): App {
  return {
    workspace: {
      getActiveFile: () => null,
    },
  } as unknown as App;
}

function store(): ChatSessionStore {
  return {
    getActiveConversationId: () => "conversation-1",
    getSnapshot: () => ({ messageHistory: [] }),
  } as unknown as ChatSessionStore;
}

function settings(
  agenticMode: boolean,
  policy: VaultOpPolicy = DEFAULT_VAULT_OP_POLICY,
): PluginSettings {
  return {
    ...DEFAULT_SETTINGS,
    agenticMode,
    vaultOpPolicy: { ...policy },
  };
}

async function prepare(options: {
  provider: ProviderOption;
  agenticMode: boolean;
  posture?: ApprovalPosture;
  policy?: VaultOpPolicy;
  trainedForToolUse?: boolean;
  disableBuiltinSystemPrompts?: boolean;
  anthropicCacheEnabled?: boolean;
  memoriesEnabled?: boolean;
  ragAvailability?: RagAvailability;
}) {
  const currentSettings = settings(options.agenticMode, options.policy);
  currentSettings.memoriesEnabled = options.memoriesEnabled ?? false;
  const ragAvailability = options.ragAvailability ?? "no-backend";
  return prepareApiMessages({
    app: app(),
    store: store(),
    settings: currentSettings,
    posture: options.posture ?? "ask",
    ragService: {
      availability: () => ragAvailability,
      isReady: () => ragAvailability === "ready",
    } as RagService,
    memoryService: new MemoryService(() => currentSettings.memories),
    activeProvider: options.provider,
    modelCapabilities:
      options.provider === "lmstudio"
        ? { trainedForToolUse: options.trainedForToolUse }
        : undefined,
    disableBuiltinSystemPrompts: options.disableBuiltinSystemPrompts,
    anthropicCacheEnabled: options.anthropicCacheEnabled,
  });
}

describe("ask_user direct request preparation", () => {
  it.each(["anthropic", "openai"] as const)(
    "exposes ask_user only for agentic %s requests",
    async (provider) => {
      const enabled = await prepare({ provider, agenticMode: true });
      const disabled = await prepare({ provider, agenticMode: false });

      expect(enabled.tools?.map((tool) => tool.name)).toContain("ask_user");
      expect(disabled.tools).toBeUndefined();
    },
  );

  it.each([
    { trainedForToolUse: true, present: true },
    { trainedForToolUse: false, present: false },
    { trainedForToolUse: undefined, present: false },
  ])(
    "uses only LM Studio trainedForToolUse=$trainedForToolUse",
    async ({ trainedForToolUse, present }) => {
      const request = await prepare({
        provider: "lmstudio",
        agenticMode: true,
        trainedForToolUse,
      });
      const names = request.tools?.map((tool) => tool.name) ?? [];

      expect(names.includes("ask_user")).toBe(present);
      if (!present) expect(request.tools).toBeUndefined();
    },
  );

  it.each([
    { label: "Layer 1", anthropicCacheEnabled: false },
    { label: "Layer 2", anthropicCacheEnabled: true },
  ])("keeps ask_user in Anthropic $label", async ({ anthropicCacheEnabled }) => {
    const request = await prepare({
      provider: "anthropic",
      agenticMode: true,
      anthropicCacheEnabled,
    });

    expect(request.tools?.map((tool) => tool.name)).toContain("ask_user");
    if (anthropicCacheEnabled) {
      expect(request.toolSearch?.nonDeferredToolNames).toContain("ask_user");
    } else {
      expect(request.toolSearch).toBeUndefined();
    }
  });

  it("keeps ask_user available under every posture and vault policy", async () => {
    for (const posture of ["ask", "auto"] as const) {
      for (const policy of [DEFAULT_VAULT_OP_POLICY, DENY_ALL]) {
        const request = await prepare({
          provider: "anthropic",
          agenticMode: true,
          posture,
          policy,
        });
        expect(request.allowedToolNames).toContain("ask_user");
      }
    }
  });

  it("adds built-in ask guidance only when built-in prompts are enabled", async () => {
    const enabled = await prepare({ provider: "openai", agenticMode: true });
    const disabled = await prepare({
      provider: "openai",
      agenticMode: true,
      disableBuiltinSystemPrompts: true,
    });

    expect(enabled.systemPrompt).toContain(ASK_USER_SYSTEM_GUIDANCE);
    expect(disabled.systemPrompt).not.toContain(ASK_USER_SYSTEM_GUIDANCE);
    expect(disabled.tools?.find((tool) => tool.name === "ask_user")?.description).toBeTruthy();
  });

  it("keeps ask_user across the direct provider, posture, memory, RAG, and layer matrix", async () => {
    const surfaces = [
      { provider: "anthropic" as const, anthropicCacheEnabled: false },
      { provider: "anthropic" as const, anthropicCacheEnabled: true },
      { provider: "openai" as const },
      { provider: "lmstudio" as const, trainedForToolUse: true },
    ];

    for (const surface of surfaces) {
      for (const posture of ["ask", "auto"] as const) {
        for (const memoriesEnabled of [false, true]) {
          for (const ragAvailability of ["ready", "no-backend"] as const) {
            const request = await prepare({
              ...surface,
              agenticMode: true,
              posture,
              memoriesEnabled,
              ragAvailability,
            });
            expect(
              request.tools?.filter((tool) => tool.name === "ask_user"),
            ).toHaveLength(1);
          }
        }
      }
    }
  });
});

// Responses client plan R2 (G10): OpenAI routes a stable prompt_cache_key's prefix to one cache
// on models before GPT-5.6; the conversation id is stable for exactly the prefix that grows.
describe("prompt cache key", () => {
  it("is the conversation id on OpenAI and ChatGPT plan requests only", async () => {
    expect((await prepare({ provider: "openai", agenticMode: false })).promptCacheKey).toBe(
      "conversation-1",
    );
    // The plan's cache serves later turns of a conversation too (gate 2).
    expect((await prepare({ provider: "chatgpt", agenticMode: false })).promptCacheKey).toBe(
      "conversation-1",
    );
    expect(
      (await prepare({ provider: "anthropic", agenticMode: false })).promptCacheKey,
    ).toBeUndefined();
    expect(
      (await prepare({ provider: "lmstudio", agenticMode: false })).promptCacheKey,
    ).toBeUndefined();
  });
});
