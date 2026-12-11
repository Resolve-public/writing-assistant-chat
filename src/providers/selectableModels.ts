import type {
  CompletionModel,
  CustomModelEntry,
  EmbeddingModel,
  ModelRole,
  PluginSettings,
  ProviderOption,
} from "../shared/types";
import { PROVIDER_OPTIONS, modelKey } from "../shared/modelKeys";
import { assertNever } from "../utils";
import { getCatalogCompletionModels, getCatalogEmbeddingModels } from "./catalog";

/**
 * The composed model read path: `enabled providers' catalogs + LM Studio's
 * last-seen discovery + custom entries`, derived at read time from settings.
 *
 * INVARIANT: every consumer of "what models can I pick" (chat selector, RAG
 * embedding choice, knowledge graph, benchmark) goes through these helpers.
 * Reading any other source would make provider enablement advisory and let a
 * disabled provider's models leak into selection.
 *
 * One source of truth per fact: cloud catalogs ship in code (providers/catalog),
 * local models live in LM Studio and the ChatGPT plan's in its discovery (each
 * cached last-seen in settings), enablement lives in `providerSettings`.
 */

/** A provider's own completion models, before custom entries. */
export function providerCompletionModels(
  settings: PluginSettings,
  provider: ProviderOption,
): CompletionModel[] {
  switch (provider) {
    case "lmstudio":
      return settings.lmStudioModelCache.completion;
    case "chatgpt":
      return settings.chatGptModelCache.completion;
    case "anthropic":
    case "openai":
    case "claudecode":
      return getCatalogCompletionModels(provider);
    default:
      return assertNever(provider);
  }
}

/** A provider's own embedding models, before custom entries. The ChatGPT plan has none. */
export function providerEmbeddingModels(
  settings: PluginSettings,
  provider: ProviderOption,
): EmbeddingModel[] {
  switch (provider) {
    case "lmstudio":
      return settings.lmStudioModelCache.embedding;
    case "chatgpt":
      return [];
    case "anthropic":
    case "openai":
    case "claudecode":
      return getCatalogEmbeddingModels(provider);
    default:
      return assertNever(provider);
  }
}

function customEntriesFor(
  settings: PluginSettings,
  provider: ProviderOption,
  role: ModelRole,
): CustomModelEntry[] {
  return (settings.customModels[provider] ?? []).filter(
    (entry) => entry.role === role && entry.modelId.trim().length > 0,
  );
}

function dedupeById<T extends { id: string }>(models: T[]): T[] {
  const seen = new Set<string>();
  return models.filter((model) => {
    if (seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  });
}

export function getSelectableCompletionModels(settings: PluginSettings): CompletionModel[] {
  const models: CompletionModel[] = [];
  for (const provider of PROVIDER_OPTIONS) {
    if (!settings.providerSettings[provider].enabled) continue;
    models.push(...providerCompletionModels(settings, provider));
    for (const entry of customEntriesFor(settings, provider, "completion")) {
      models.push({
        id: modelKey(provider, entry.modelId),
        name: entry.name || entry.modelId,
        modelId: entry.modelId,
        provider,
      });
    }
  }
  return dedupeById(models);
}

export function getSelectableEmbeddingModels(settings: PluginSettings): EmbeddingModel[] {
  const models: EmbeddingModel[] = [];
  for (const provider of PROVIDER_OPTIONS) {
    if (!settings.providerSettings[provider].enabled) continue;
    models.push(...providerEmbeddingModels(settings, provider));
    for (const entry of customEntriesFor(settings, provider, "embedding")) {
      models.push({
        id: modelKey(provider, entry.modelId),
        name: entry.name || entry.modelId,
        modelId: entry.modelId,
        provider,
      });
    }
  }
  return dedupeById(models);
}
