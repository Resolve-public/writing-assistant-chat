import type { ProviderOption, ProviderSettingsMap } from "../shared/types";
import type { ChatClient } from "../api/chatClient";
import type { ProviderDescriptor } from "./types";
import type { CredentialResolver, CredentialStore } from "./credentials";
import { PROVIDER_DESCRIPTORS, isOpenAIDefaultBaseUrl } from "./descriptors";
import { LMStudioClient } from "../api/LMStudioClient";
import { AnthropicClient } from "../api/AnthropicClient";
import { OpenAIClient } from "../api/OpenAIClient";
import {
  OpenAIResponsesClient,
  apiKeyResponsesProfile,
  chatGptPlanResponsesProfile,
} from "../api/OpenAIResponsesClient";
import { ClaudeCodeClient } from "../api/ClaudeCodeClient";
import type { ClaudeCodeRuntime } from "../api/ClaudeCodeClient";
import { assertNever } from "../utils";

export function getProviderDescriptor(id: ProviderOption): ProviderDescriptor {
  return PROVIDER_DESCRIPTORS[id];
}

export function createChatClient(
  provider: ProviderOption,
  providerSettings: ProviderSettingsMap,
  /**
   * Where keyed providers get their credential, and the ChatGPT plan its account. Passed,
   * not reached for, so tests need no global.
   */
  credentials: CredentialStore,
  /** Extra runtime context only the Claude Code provider needs (vault root, MCP server). */
  claudeCodeRuntime?: ClaudeCodeRuntime
): ChatClient {
  switch (provider) {
    case "anthropic":
      return new AnthropicClient(() => credentials.resolve("anthropic"));
    case "openai":
      return createOpenAIClient(providerSettings.openai.baseUrl, () => credentials.resolve("openai"));
    case "lmstudio":
      return new LMStudioClient(
        providerSettings.lmstudio.baseUrl,
        providerSettings.lmstudio.bypassCors
      );
    case "claudecode":
      return new ClaudeCodeClient(providerSettings.claudecode.claudePath, claudeCodeRuntime);
    case "chatgpt":
      return new OpenAIResponsesClient(chatGptPlanResponsesProfile(credentials.chatGpt()));
    default:
      return assertNever(provider);
  }
}

/** OpenAI itself speaks Responses; a gateway keeps Chat Completions (ADR-0042). */
function createOpenAIClient(
  baseUrl: string,
  resolveKey: CredentialResolver,
): OpenAIResponsesClient | OpenAIClient {
  return isOpenAIDefaultBaseUrl(baseUrl)
    ? new OpenAIResponsesClient(apiKeyResponsesProfile(resolveKey, baseUrl))
    : new OpenAIClient(resolveKey, baseUrl);
}

/**
 * The model ids the `openai` provider's address serves: the key's account at OpenAI, or a
 * gateway's list. One `GET /models` through the same client a chat request would use, so it
 * meets the same address, key and transport.
 */
export async function listOpenAIModelIds(
  baseUrl: string,
  resolveKey: CredentialResolver,
  signal?: AbortSignal,
): Promise<string[]> {
  const models = await createOpenAIClient(baseUrl, resolveKey).listModels(signal);
  return models.map((model) => model.id);
}
