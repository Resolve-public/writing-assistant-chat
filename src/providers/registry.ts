import type { ProviderOption, ProviderSettingsMap } from "../shared/types";
import type { ChatClient } from "../api/chatClient";
import type { ProviderDescriptor } from "./types";
import type { CredentialStore } from "./credentials";
import { PROVIDER_DESCRIPTORS } from "./descriptors";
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

/**
 * Whether the `openai` provider points at OpenAI itself. Only then does it speak the Responses
 * API; any other base URL is treated as an OpenAI-compatible gateway, which may implement Chat
 * Completions only, and keeps that client. Case and a trailing slash do not matter.
 */
export function isOpenAIDefaultBaseUrl(baseUrl: string): boolean {
  const normalize = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();
  return normalize(baseUrl) === normalize(PROVIDER_DESCRIPTORS.openai.defaultBaseUrl ?? "");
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
    case "openai": {
      const baseUrl = providerSettings.openai.baseUrl;
      const resolveKey = () => credentials.resolve("openai");
      return isOpenAIDefaultBaseUrl(baseUrl)
        ? new OpenAIResponsesClient(apiKeyResponsesProfile(resolveKey, baseUrl))
        : new OpenAIClient(resolveKey, baseUrl);
    }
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
