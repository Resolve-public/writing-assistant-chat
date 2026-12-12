import type { OpenAIModelCache } from "../shared/types";
import type { OpenAIModelRefreshOutcome } from "../services/OpenAIModelDiscovery";
import { isOpenAIDefaultBaseUrl, sameBaseUrl } from "../providers/descriptors";

/** What the OpenAI card's models section says. */
export interface OpenAIModelsView {
  /** The line beside the section title: where the list comes from, and when it was checked. */
  meta: string;
  /** Why the latest check this session did not update the list, or null when nothing to say. */
  problem: string | null;
}

/**
 * The OpenAI card's model-list copy (account model discovery plan, Stage 3). Pure, so every
 * state is tested without a DOM.
 */
export function openAIModelsView(
  cache: OpenAIModelCache,
  baseUrl: string,
  outcome: OpenAIModelRefreshOutcome | null,
  now: number,
): OpenAIModelsView {
  const atOpenAI = isOpenAIDefaultBaseUrl(baseUrl);
  const listedHere = cache.discoveredAt !== null && sameBaseUrl(cache.baseUrl, baseUrl);
  const meta = listedHere
    ? `${atOpenAI ? "Models your key can use" : "Models this address lists"}, checked ${ago(
        now - (cache.discoveredAt ?? now),
      )}`
    : `Built-in catalog, not yet checked against ${atOpenAI ? "your key" : "this address"}`;
  return { meta, problem: problemLine(outcome, atOpenAI) };
}

function problemLine(outcome: OpenAIModelRefreshOutcome | null, atOpenAI: boolean): string | null {
  if (outcome === null || outcome.ok) return null;
  switch (outcome.reason) {
    // The key row already says a key is needed.
    case "no-key":
      return null;
    case "refused":
      return (
        `${atOpenAI ? "OpenAI" : "The address"} refused this key, so the list was not ` +
        "updated. Check the key, then refresh."
      );
    case "failed":
      return `The last check failed, so the list was not updated (${outcome.detail}).`;
  }
}

/** "just now", "5 minutes ago", "1 hour ago", "3 days ago". A clock that ran back reads "just now". */
export function ago(elapsedMs: number): string {
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return plural(hours, "hour");
  return plural(Math.floor(hours / 24), "day");
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}
