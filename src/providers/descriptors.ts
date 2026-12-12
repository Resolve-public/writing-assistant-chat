import type { ProviderOption } from "../shared/types";
import { assertNever } from "../utils";
import type { ProviderDescriptor } from "./types";

const lmstudio: ProviderDescriptor = {
  id: "lmstudio",
  label: "LM Studio",
  kind: "local",
  billing: { model: "free" },
  authType: "none",
  defaultContextStrategy: "always",
  supportedParams: {
    temperature: true,
    maxTokens: true,
    topP: true,
    topK: true,
    minP: true,
    repeatPenalty: true,
  },
  // Deliberately empty: LM Studio reasoning support is strictly per model,
  // discovered via `capabilities.reasoning.allowed_options`. A model without
  // the capability can hard-fail on a forwarded reasoning value (jinja
  // template render error), so an undiscovered model offers nothing, never a
  // guessed vocabulary.
  reasoningLevels: [],
  supportsModelDiscovery: true,
  supportsToolUse: false,
  turnCapabilities: {
    captureOrder: "exact",
    toolCorrelation: "provider_id",
    coldReplay: "structural",
    nativeResume: false,
  },
  defaultBaseUrl: "http://localhost:1234/v1",
  requiresBaseUrl: true,
};

const anthropic: ProviderDescriptor = {
  id: "anthropic",
  label: "Anthropic",
  kind: "cloud",
  billing: { model: "per-token" },
  authType: "api-key",
  defaultContextStrategy: "on-change",
  supportedParams: {
    temperature: true,
    maxTokens: "required",
    topP: true,
    topK: true,
    minP: false,
    repeatPenalty: false,
  },
  // Fallback for non-adaptive / unknown ids only: adaptive-capable Anthropic
  // models resolve per model in reasoningLevels.ts (xhigh/max where honored,
  // shipped with the tool-use thinking round trip).
  reasoningLevels: ["off", "low", "medium", "high"],
  supportsModelDiscovery: true,
  supportsToolUse: true,
  turnCapabilities: {
    captureOrder: "exact",
    toolCorrelation: "provider_id",
    coldReplay: "structural",
    nativeResume: false,
  },
  defaultBaseUrl: null,
  requiresBaseUrl: false,
};

const openai: ProviderDescriptor = {
  id: "openai",
  label: "OpenAI",
  kind: "cloud",
  billing: { model: "per-token" },
  authType: "api-key",
  defaultContextStrategy: "on-change",
  supportedParams: {
    temperature: true,
    maxTokens: true,
    topP: true,
    topK: false,
    minP: false,
    repeatPenalty: false,
  },
  // Levels resolve per model from the catalog (reasoningLevels.ts); a model the catalog
  // does not describe offers none, matching the standard body it is sent.
  reasoningLevels: [],
  supportsModelDiscovery: true,
  supportsToolUse: true,
  turnCapabilities: {
    captureOrder: "exact",
    toolCorrelation: "provider_id",
    coldReplay: "structural",
    nativeResume: false,
  },
  defaultBaseUrl: "https://api.openai.com/v1",
  requiresBaseUrl: true,
};

const claudecode: ProviderDescriptor = {
  id: "claudecode",
  label: "Claude Code",
  kind: "cloud",
  // Billed by the user's Claude subscription. The SDK still reports a
  // `total_cost_usd`, which is stored but never shown as a per-message charge.
  billing: { model: "subscription", label: "Subscription" },
  authType: "none",
  defaultContextStrategy: "on-change",
  // Claude Code takes no sampling parameters, it runs its own agent harness.
  supportedParams: {
    temperature: false,
    maxTokens: false,
    topP: false,
    topK: false,
    minP: false,
    repeatPenalty: false,
  },
  // Effort is not a sampling param; it is a harness-level control the CLI/SDK
  // explicitly expose (`Options.effort` / `--effort`). No `off`: Fable 5 cannot
  // disable thinking; no `on`: meaningless under effort tiers.
  reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
  supportsModelDiscovery: true,
  // Claude Code is tool-centric, so it reports as tool-capable. NOTE: it receives
  // the plugin's tools through the in-process MCP server, NOT via request.tools,
  // `prepareApiMessages` deliberately skips attaching CanonicalToolDefinition tools
  // for this provider so the plugin's own tool loop/timeline stays out of the way.
  supportsToolUse: true,
  turnCapabilities: {
    captureOrder: "exact",
    toolCorrelation: "provider_id",
    coldReplay: "textual",
    nativeResume: true,
  },
  defaultBaseUrl: null,
  requiresBaseUrl: false,
};

/**
 * The user's ChatGPT plan through OpenAI's Sign in with ChatGPT route (RFC-0019,
 * ADR-0042's Responses client with the plan profile). The route exists only on the API
 * host, so the address is fixed.
 */
const chatgpt: ProviderDescriptor = {
  id: "chatgpt",
  label: "ChatGPT",
  kind: "cloud",
  billing: { model: "subscription", label: "ChatGPT plan" },
  authType: "oauth",
  defaultContextStrategy: "on-change",
  // The plan route refuses `temperature`, `top_p` and `max_output_tokens` (the Sign in with
  // ChatGPT docs).
  supportedParams: {
    temperature: false,
    maxTokens: false,
    topP: false,
    topK: false,
    minP: false,
    repeatPenalty: false,
  },
  // Levels resolve per model from the discovered rows (reasoningLevels.ts).
  reasoningLevels: [],
  supportsModelDiscovery: true,
  supportsToolUse: true,
  turnCapabilities: {
    captureOrder: "exact",
    toolCorrelation: "provider_id",
    coldReplay: "structural",
    nativeResume: false,
  },
  defaultBaseUrl: null,
  requiresBaseUrl: false,
};

export const PROVIDER_DESCRIPTORS: Record<ProviderOption, ProviderDescriptor> = {
  lmstudio,
  anthropic,
  openai,
  claudecode,
  chatgpt,
};

/**
 * Whether the provider bills per token (Anthropic, OpenAI) versus a free local
 * model or a flat subscription. Lives here so cost-facing surfaces (the message
 * usage badge, the composer capacity ring, the price-table estimate) share one
 * billing fact.
 */
export function isMeteredProvider(provider: ProviderOption | undefined): boolean {
  if (provider === undefined) return false;
  const billing = PROVIDER_DESCRIPTORS[provider].billing;
  switch (billing.model) {
    case "per-token":
      return true;
    case "free":
    case "subscription":
      return false;
    default:
      return assertNever(billing);
  }
}

/**
 * The label cost surfaces show in place of a price for a subscription provider
 * ("Subscription", "ChatGPT plan"), or null for any provider that is not one.
 */
export function subscriptionLabel(provider: ProviderOption | undefined): string | null {
  if (provider === undefined) return null;
  const billing = PROVIDER_DESCRIPTORS[provider].billing;
  switch (billing.model) {
    case "subscription":
      return billing.label;
    case "free":
    case "per-token":
      return null;
    default:
      return assertNever(billing);
  }
}

/**
 * Whether enablement gates on a held credential: a linked key, or a signed-in
 * account. A provider with nothing to hold gates on its kind instead (see
 * `deriveEnabled` in settingsMigration.ts).
 */
export function gatesOnCredential(provider: ProviderOption): boolean {
  const authType = PROVIDER_DESCRIPTORS[provider].authType;
  switch (authType) {
    case "api-key":
    case "oauth":
      return true;
    case "none":
      return false;
    default:
      return assertNever(authType);
  }
}

/** Whether two base URLs name the same address. Case and a trailing slash do not matter. */
export function sameBaseUrl(a: string, b: string): boolean {
  const normalize = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();
  return normalize(a) === normalize(b);
}

/**
 * Whether the `openai` provider points at OpenAI itself. Only then does it speak the Responses
 * API; any other base URL is treated as an OpenAI-compatible gateway, which may implement Chat
 * Completions only, and keeps that client.
 */
export function isOpenAIDefaultBaseUrl(baseUrl: string): boolean {
  return sameBaseUrl(baseUrl, PROVIDER_DESCRIPTORS.openai.defaultBaseUrl ?? "");
}

/**
 * Icon id per provider. Lives at the descriptor layer so the Providers tab
 * cards and the chat model selector rail share one source per fact. These are
 * brand logomarks registered into Obsidian's icon library by
 * `registerBrandIcons()` (brandIcons.ts) at plugin load, not Lucide names.
 */
export const PROVIDER_ICONS: Record<ProviderOption, string> = {
  lmstudio: "lmsa-brand-lmstudio",
  anthropic: "lmsa-brand-anthropic",
  openai: "lmsa-brand-openai",
  claudecode: "lmsa-brand-claudecode",
  chatgpt: "lmsa-brand-chatgpt",
};
