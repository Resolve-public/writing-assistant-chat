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
import { isOpenAIDefaultBaseUrl, sameBaseUrl } from "./descriptors";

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
 * cached last-seen in settings), which OpenAI models an account or gateway serves
 * lives in its own listing (cached the same way, facts still from the catalog),
 * enablement lives in `providerSettings`.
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
    case "openai":
      return openAICompletionModels(settings);
    case "anthropic":
    case "claudecode":
      return getCatalogCompletionModels(provider);
    default:
      return assertNever(provider);
  }
}

/**
 * The ids the `openai` provider's current address listed, or null when it has not listed them:
 * never listed, or listed from another address than the one the provider points at now. The
 * first check is not covered by the second: a never-listed cache has a blank address, and so
 * does a provider whose address field the user cleared.
 */
function listedOpenAIIds(settings: PluginSettings): Set<string> | null {
  const cache = settings.openAIModelCache;
  if (cache.discoveredAt === null) return null;
  if (!sameBaseUrl(cache.baseUrl, settings.providerSettings.openai.baseUrl)) return null;
  return new Set(cache.modelIds);
}

/**
 * At OpenAI, only the catalog models the key's account has: the account's list also carries
 * speech, realtime and search models the catalog's rules cannot tell apart from chat models
 * (account model discovery plan, D6). At a gateway, every id it lists, described by the catalog
 * where an id matches, since the catalog describes OpenAI's own models and not a gateway's.
 */
function openAICompletionModels(settings: PluginSettings): CompletionModel[] {
  const catalog = getCatalogCompletionModels("openai");
  const listed = listedOpenAIIds(settings);
  if (listed === null) return catalog;
  if (isOpenAIDefaultBaseUrl(settings.providerSettings.openai.baseUrl)) {
    return catalog.filter((model) => listed.has(model.modelId));
  }
  const embeddingIds = new Set(getCatalogEmbeddingModels("openai").map((model) => model.modelId));
  return settings.openAIModelCache.modelIds
    .filter((modelId) => !embeddingIds.has(modelId))
    .map(
      (modelId) =>
        catalog.find((model) => model.modelId === modelId) ?? {
          id: modelKey("openai", modelId),
          name: modelId,
          modelId,
          provider: "openai",
        },
    );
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
    case "openai": {
      const listed = listedOpenAIIds(settings);
      const catalog = getCatalogEmbeddingModels("openai");
      return listed === null ? catalog : catalog.filter((model) => listed.has(model.modelId));
    }
    case "anthropic":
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
