import type { ApiReasoningEffort, ReasoningLevel, SamplingParams } from "../shared/types";
import type { OpenAIRequestFacts } from "../providers/catalog";
import type { ResponsesToolNamespace } from "../tools/formatters/responses";
import type { ResponsesInputItem } from "./buildResponsesInput";
import { toChatReasoningEffort } from "./buildPayload";

export interface ResponsesPayloadOptions {
  /** The namespaced tool superset ({@link ../tools/formatters/responses.formatResponsesTools}). */
  tools?: ResponsesToolNamespace[];
  /** Stable per conversation, so earlier models route its growing prefix to one cache. */
  promptCacheKey?: string;
}

/**
 * The effort values a model takes on the Responses API: its whole catalog list, `max`
 * included (Chat Completions is the endpoint that drops it). Empty for a model the catalog
 * does not describe.
 */
export function responsesReasoningEfforts(facts: OpenAIRequestFacts | null): ApiReasoningEffort[] {
  return facts ? facts.reasoningEfforts : [];
}

/** The plugin's level as a Responses `reasoning.effort` value. */
export function toResponsesEffort(level: ReasoningLevel | null): ApiReasoningEffort | null {
  return level === "max" ? "max" : toChatReasoningEffort(level);
}

/**
 * Build the JSON body for a Responses API request (RFC-0019 decision 20, the API-key profile).
 *
 * Always stateless and streaming (`store: false`, `stream: true`); the plugin's transcript is
 * the context authority. The rest is an allow-list over the model's catalog facts
 * ({@link ../providers/catalog.getOpenAIRequestFacts}):
 * - `reasoning.effort` only with a value the model lists;
 * - `temperature` and `top_p` only for a model marked as sampling, and only while no effort,
 *   or `none`, is sent: with any other effort every model refuses `temperature`;
 * - `max_output_tokens` when the profile sets a maximum;
 * - tools in one namespace, with `parallel_tool_calls: false` to keep one call per round.
 * A model the catalog does not describe gets none of the per-model fields.
 *
 * Each rule was measured model by model against the live API; the records are in
 * docs/work/rfcs/references/openai-responses-api/probe-2026-12-09/README.md.
 */
export function buildResponsesPayload(
  model: string,
  input: ResponsesInputItem[],
  params: SamplingParams,
  facts: OpenAIRequestFacts | null,
  options: ResponsesPayloadOptions = {},
): string {
  const body: Record<string, unknown> = { model, store: false, stream: true, input };
  if (options.promptCacheKey) body.prompt_cache_key = options.promptCacheKey;

  const accepted = responsesReasoningEfforts(facts);
  const effort = params.lowestEffort
    ? (accepted[0] ?? null)
    : acceptedEffort(toResponsesEffort(params.reasoning), accepted);
  if (effort !== null) body.reasoning = { effort };

  if (facts?.sampling && (effort === null || effort === "none")) {
    body.temperature = params.temperature;
    if (params.topP !== null) body.top_p = params.topP;
  }

  if (params.maxTokens !== null) body.max_output_tokens = params.maxTokens;

  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools;
    body.parallel_tool_calls = false;
  }
  return JSON.stringify(body);
}

function acceptedEffort(
  effort: ApiReasoningEffort | null,
  accepted: ApiReasoningEffort[],
): ApiReasoningEffort | null {
  return effort !== null && accepted.includes(effort) ? effort : null;
}
