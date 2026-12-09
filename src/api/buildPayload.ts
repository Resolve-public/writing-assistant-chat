import type {
  ApiReasoningEffort,
  Message,
  ReasoningLevel,
  SamplingParams,
} from "../shared/types";
import type { OpenAITool } from "../tools/formatters/openai";

/**
 * The Chat Completions effort vocabulary both the LM Studio and OpenAI paths speak: the API
 * vocabulary without `max`, which no model accepts on this endpoint (measured, see buildOpenAIChatPayload).
 */
export type ChatReasoningEffort = Exclude<ApiReasoningEffort, "max">;

/**
 * The plugin's reasoning level as a Chat Completions `reasoning_effort` value. `off` is
 * `none`; `on`, which names no grade, is the neutral `medium`. `max` has no value on this
 * endpoint on either provider, so it maps to nothing and is never offered here.
 */
export function toChatReasoningEffort(level: ReasoningLevel | null): ChatReasoningEffort | null {
  switch (level) {
    case "off": return "none";
    case "on": return "medium";
    case "low":
    case "medium":
    case "high":
    case "xhigh":
      return level;
    default: return null;
  }
}

/**
 * Build the JSON request body for LM Studio's OpenAI-compatible chat completion.
 * Extracted as a pure function so it can be unit-tested independently
 * of the HTTP transport layer. OpenAI's own endpoint takes a different field set and
 * has its own builder, {@link ./buildOpenAIChatPayload.buildOpenAIChatPayload}.
 *
 * The level goes out as `reasoning_effort`: the compat endpoint ignores a top-level
 * `reasoning` entirely and honours `reasoning_effort` (lmstudio-api.md, probe E7).
 */
export function buildCompletionPayload(
  model: string,
  messages: Message[],
  params: SamplingParams,
  stream: boolean,
  tools?: OpenAITool[],
  includeUsage?: boolean,
): string {
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: params.temperature,
    stream,
  };
  if (params.maxTokens !== null) body.max_tokens = params.maxTokens;
  if (params.topP !== null) body.top_p = params.topP;
  if (params.topK !== null) body.top_k = params.topK;
  if (params.minP !== null) body.min_p = params.minP;
  if (params.repeatPenalty !== null) body.repeat_penalty = params.repeatPenalty;
  const effort = toChatReasoningEffort(params.reasoning);
  if (effort !== null) body.reasoning_effort = effort;
  if (tools && tools.length > 0) {
    body.tools = tools;
    // Force one tool call per assistant turn. The in-loop approval gate (ask mode)
    // pauses on each tool call and feeds the user's approve/decline back to the model
    // before it writes the next one; that gate is only a real per-tool gate when a
    // round holds a single call. Without this, a model emitting parallel calls (e.g.
    // five create_directory ops at once) commits to the whole batch up front, so the
    // serial approval UI can no longer let the model respond to feedback between them.
    // Engines that don't honor this OpenAI-compatible field fall back to the round cap.
    body.parallel_tool_calls = false;
  }
  // Opt-in usage accounting: asks OpenAI-compatible endpoints to emit a terminal
  // chunk (empty `choices`, populated `usage`) before [DONE]. Only valid with
  // stream:true; opt-in so endpoints that ignore it (LM Studio) stay untouched.
  if (stream && includeUsage) body.stream_options = { include_usage: true };
  return JSON.stringify(body);
}
