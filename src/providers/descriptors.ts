import type { ProviderOption } from "../shared/types";
import type { ProviderDescriptor } from "./types";

const lmstudio: ProviderDescriptor = {
  id: "lmstudio",
  label: "LM Studio",
  kind: "local",
  billingModel: "free",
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
  billingModel: "per-token",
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
  billingModel: "per-token",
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
  billingModel: "per-token",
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

export const PROVIDER_DESCRIPTORS: Record<ProviderOption, ProviderDescriptor> = {
  lmstudio,
  anthropic,
  openai,
  claudecode,
};

/**
 * Whether the provider bills per token (Anthropic, OpenAI, Claude Code) versus a
 * free/local model (LM Studio). Lives here so cost-facing surfaces (the message
 * usage badge, the composer capacity ring) share one billing fact. Note Claude
 * Code is metered here yet billed by subscription, so cost-display callers still
 * special-case it: it reports a `total_cost_usd` they deliberately don't surface
 * as a per-message charge.
 */
export function isMeteredProvider(provider: ProviderOption | undefined): boolean {
  return provider !== undefined && PROVIDER_DESCRIPTORS[provider].billingModel === "per-token";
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
};
