import type { Message, SamplingParams } from "../shared/types";
import type { OpenAIRequestFacts } from "../providers/catalog";
import type { OpenAITool } from "../tools/formatters/openai";
import type { ChatReasoningEffort } from "./buildPayload";
import { toChatReasoningEffort } from "./buildPayload";

export interface OpenAIChatPayloadOptions {
  stream: boolean;
  tools?: OpenAITool[];
  /**
   * The model rejected `parallel_tool_calls` earlier this session, so the field is left
   * out (see `OpenAIClient`).
   */
  omitParallelToolCalls?: boolean;
}

/**
 * The effort values a model takes on Chat Completions: its catalog list without `max`,
 * which this endpoint accepts on no model even where the Responses API does. Empty for a
 * model the catalog does not describe. The reasoning levels offered for OpenAI are read
 * from this same list, so the selector never offers a value this builder would drop.
 */
export function chatReasoningEfforts(facts: OpenAIRequestFacts | null): ChatReasoningEffort[] {
  if (!facts) return [];
  return facts.reasoningEfforts.filter(
    (effort): effort is ChatReasoningEffort => effort !== "max",
  );
}

/**
 * Build the JSON request body for OpenAI's Chat Completions endpoint.
 *
 * OpenAI rejects fields per model, so the body follows the model's catalog facts
 * ({@link ../providers/catalog.getOpenAIRequestFacts}) rather than the profile alone:
 * - `reasoning_effort` only with a value the model lists; never a top-level `reasoning`.
 * - `temperature` and `top_p` only for a model the catalog marks as sampling, and only
 *   while no effort, or `none`, is sent: a reasoning model refuses a custom temperature
 *   at any other effort.
 * - The output cap is always `max_completion_tokens`; reasoning models refuse `max_tokens`.
 * - A model the catalog does not describe gets the standard body, which every model
 *   measured accepts: no sampling and no effort, so it runs on its own defaults.
 *
 * Each rule was measured model by model against the live API; the records are in
 * docs/work/rfcs/references/openai-responses-api/probe-2026-12-09/README.md.
 */
export function buildOpenAIChatPayload(
  model: string,
  messages: Message[],
  params: SamplingParams,
  facts: OpenAIRequestFacts | null,
  options: OpenAIChatPayloadOptions,
): string {
  const body: Record<string, unknown> = { model, messages, stream: options.stream };

  const effort = effortToSend(params, chatReasoningEfforts(facts));
  if (effort !== null) body.reasoning_effort = effort;

  if (facts?.sampling && (effort === null || effort === "none")) {
    body.temperature = params.temperature;
    if (params.topP !== null) body.top_p = params.topP;
  }

  if (params.maxTokens !== null) body.max_completion_tokens = params.maxTokens;

  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools;
    // One tool call per round keeps the in-loop approval gate a per-tool gate; see
    // buildCompletionPayload for the full rationale.
    if (!options.omitParallelToolCalls) body.parallel_tool_calls = false;
  }

  if (options.stream) body.stream_options = { include_usage: true };
  return JSON.stringify(body);
}

function effortToSend(
  params: SamplingParams,
  accepted: ChatReasoningEffort[],
): ChatReasoningEffort | null {
  if (params.lowestEffort) return accepted[0] ?? null;
  const effort = toChatReasoningEffort(params.reasoning);
  return effort !== null && accepted.includes(effort) ? effort : null;
}
