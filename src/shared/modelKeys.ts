import type { ProviderOption } from "./types";

/**
 * Composed model identity: `provider:modelId`.
 *
 * This is the durable key used everywhere a model is referenced (conversation
 * metas, RAG / knowledge-graph selections). It matches what execution already
 * keys on, so the reference and the request can never disagree. Kept in
 * `shared/` (no obsidian, no provider imports) so both settings migration and
 * runtime code can use it.
 */

/**
 * Every provider key and its display position (local first, then cloud). A
 * `Record` so a new `ProviderOption` member is a compile error here, which keeps
 * the list, the membership guard and every reader of either complete.
 */
const PROVIDER_DISPLAY_ORDER: Record<ProviderOption, number> = {
  lmstudio: 0,
  anthropic: 1,
  claudecode: 2,
  openai: 3,
  chatgpt: 4,
};

/** All provider keys in display order: local first, then each vendor's API beside its plan. */
export const PROVIDER_OPTIONS: readonly ProviderOption[] = (
  Object.keys(PROVIDER_DISPLAY_ORDER) as ProviderOption[]
).sort((a, b) => PROVIDER_DISPLAY_ORDER[a] - PROVIDER_DISPLAY_ORDER[b]);

/** Whether a value read from disk names a known provider. */
export function isProviderOption(value: unknown): value is ProviderOption {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(PROVIDER_DISPLAY_ORDER, value)
  );
}

export function modelKey(provider: ProviderOption, modelId: string): string {
  return `${provider}:${modelId}`;
}

/**
 * Split a composed key back into its parts. Returns null for anything that is
 * not a composed key, including legacy synthetic ids (`model-1`) and legacy
 * discovery ids (`completion:<id>`), whose prefix is not a valid provider.
 */
export function parseModelKey(
  key: string,
): { provider: ProviderOption; modelId: string } | null {
  const separator = key.indexOf(":");
  if (separator <= 0) return null;
  const provider = key.slice(0, separator);
  if (!isProviderOption(provider)) return null;
  const modelId = key.slice(separator + 1);
  if (!modelId) return null;
  return { provider, modelId };
}
