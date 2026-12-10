import type {
  ProviderOption,
  ProviderTurnCapabilities,
  ReasoningLevel,
} from "../shared/types";

export type ProviderKind = "local" | "cloud";
/**
 * How a provider charges for a turn. `subscription` covers a flat plan the user
 * already pays for (a Claude subscription through Claude Code, a ChatGPT plan):
 * no per-message cost exists, so surfaces show the label instead of a price.
 */
export type Billing =
  | { model: "free" }
  | { model: "per-token" }
  | { model: "subscription"; label: string };
export type BillingModel = Billing["model"];
/**
 * `api-key`: a key the user links in Obsidian's keychain. `oauth`: an account the
 * user signs in to, whose tokens the plugin holds. `none`: nothing to hold (a
 * local server, or a harness that brings its own login).
 */
export type AuthType = "none" | "api-key" | "oauth";
export type ContextStrategy = "always" | "on-change";

export interface SamplingParamSupport {
  temperature: boolean;
  /** true = optional, "required" = must always be sent with a default */
  maxTokens: boolean | "required";
  topP: boolean;
  topK: boolean;
  minP: boolean;
  repeatPenalty: boolean;
}

export interface ProviderDescriptor {
  id: ProviderOption;
  label: string;
  kind: ProviderKind;
  billing: Billing;
  authType: AuthType;
  defaultContextStrategy: ContextStrategy;
  supportedParams: SamplingParamSupport;
  /**
   * Reasoning levels this provider's models accept, the descriptor-fallback
   * layer of {@link ./reasoningLevels.resolveReasoningLevels} (per-model
   * discovery/catalog data wins where available). Empty array = reasoning
   * unsupported (no UI rendered, nothing sent).
   */
  reasoningLevels: ReasoningLevel[];
  supportsModelDiscovery: boolean;
  supportsToolUse: boolean;
  /** Maximum ordered-turn fidelity. One request may persist a lower actual tier. */
  turnCapabilities: ProviderTurnCapabilities;
  /** null = fixed URL (e.g. Anthropic). Non-null = configurable default. */
  defaultBaseUrl: string | null;
  requiresBaseUrl: boolean;
}
