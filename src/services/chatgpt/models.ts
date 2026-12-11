import type { ApiReasoningEffort, CompletionModel } from "../../shared/types";
import { modelKey } from "../../shared/modelKeys";
import { isApiReasoningEffort } from "../../shared/reasoning";

/**
 * The plan's model list (RFC-0019 gate 2): `GET /v1/models` answers `{ models: [...] }`,
 * Codex's catalog, not the API's `{ data: [...] }`. Only `visibility: "list"` entries are
 * offered, as ChatGPT's own picker does. Each row keeps what the request and the UI need:
 * the context window, image input, and the reasoning efforts the plugin can send. `ultra`
 * is not one of them: it names automatic task delegation, which the plugin's loop does
 * not do, so it is never offered.
 *
 * Returns null when the reply is not a model list at all, so the caller keeps the rows it
 * has rather than replacing them with nothing.
 */
export function parseChatGptModels(json: unknown): CompletionModel[] | null {
  if (typeof json !== "object" || json === null) return null;
  const entries = (json as { models?: unknown }).models;
  if (!Array.isArray(entries)) return null;

  const rows: CompletionModel[] = [];
  const seen = new Set<string>();
  for (const value of entries as unknown[]) {
    if (typeof value !== "object" || value === null) continue;
    const entry = value as Record<string, unknown>;
    if (entry.visibility !== "list") continue;
    if (typeof entry.slug !== "string" || entry.slug.length === 0) continue;
    if (seen.has(entry.slug)) continue;
    seen.add(entry.slug);

    const efforts = reasoningEfforts(entry.supported_reasoning_levels);
    rows.push({
      id: modelKey("chatgpt", entry.slug),
      name:
        typeof entry.display_name === "string" && entry.display_name.length > 0
          ? entry.display_name
          : entry.slug,
      modelId: entry.slug,
      provider: "chatgpt",
      ...(typeof entry.context_window === "number" && entry.context_window > 0
        ? { contextWindowSize: entry.context_window }
        : {}),
      vision: Array.isArray(entry.input_modalities) && entry.input_modalities.includes("image"),
      ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
    });
  }
  return rows;
}

function reasoningEfforts(levels: unknown): ApiReasoningEffort[] {
  if (!Array.isArray(levels)) return [];
  const efforts: ApiReasoningEffort[] = [];
  for (const level of levels as unknown[]) {
    const effort =
      typeof level === "object" && level !== null ? (level as { effort?: unknown }).effort : null;
    if (isApiReasoningEffort(effort) && !efforts.includes(effort)) efforts.push(effort);
  }
  return efforts;
}
