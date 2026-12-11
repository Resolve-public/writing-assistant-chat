import type {
  AssistantReplayEvidence,
  OpenAIOutputItemRef,
  OpenAIReasoningItem,
  OpenAIReplayCapsule,
  ProviderTurnCapabilities,
} from "../shared/types";
import type {
  AssistantStreamEvent,
  AssistantStreamMetadata,
  StopReason,
  UsageResult,
} from "./usageTypes";
import { validateProviderReplayCapsule } from "../chat/turns/assistantTurnValidation";
import { ApiHttpError } from "./apiHttpError";

export interface OpenAIResponsesStreamTranslatorOptions {
  segmentId: string;
  /** Who produced the stream; the replay capsule is tagged with it and replays only there. */
  provider?: "openai" | "chatgpt";
}

interface CallState {
  declarationKey: string;
  argumentsText: string;
}

const RESPONSES_CAPABILITIES: ProviderTurnCapabilities = {
  captureOrder: "exact",
  toolCorrelation: "provider_id",
  coldReplay: "structural",
  nativeResume: false,
};

/** Events whose payload carries output, so the transport should hand on what they produced. */
const OUTPUT_EVENTS = new Set([
  "response.output_item.added",
  "response.output_item.done",
  "response.output_text.delta",
  "response.function_call_arguments.delta",
]);

/**
 * The transport's delta extractor for the Responses API. `streamFetch` hands the consumer a
 * batch only when this returns text; what it returns is never read. Output events pace the
 * stream, so a tool call reaches the timeline as it streams rather than at the end. Lifecycle
 * and `keepalive` events do not, so a failure before any output arrives leaves the attempt
 * uncommitted and retryable.
 */
export function responsesStreamPacer(value: unknown): string | null {
  const type = asRecord(value)?.type;
  return typeof type === "string" && OUTPUT_EVENTS.has(type) ? type : null;
}

/**
 * Attempt-local translator for one OpenAI Responses API stream.
 *
 * Prose comes from `response.output_text.delta`; a function call from its
 * `output_item.added` (name and `call_id`) and argument deltas. Reasoning items produce no
 * events: they, the message and call item ids, and each message's `phase` are kept in an
 * OpenAI replay capsule at their `output` positions, so the next request can send every item
 * back exactly as returned. The terminal response's `output` is the authority for the capsule.
 *
 * An in-stream failure (an `error` event, nested or flat, or `response.failed`) is raised
 * from `translate` as an {@link ApiHttpError} with the stream's code, so retry rules and the
 * error decoration see it like an HTTP refusal.
 */
export class OpenAIResponsesStreamTranslator {
  private readonly segmentId: string;
  private readonly provider: "openai" | "chatgpt";
  private readonly calls = new Map<number, CallState>();
  private started = false;
  private ended = false;
  private responseId: string | undefined;
  private model: string | undefined;
  private stopReason: StopReason = "unknown";
  private usageValue: UsageResult | null = null;
  private finalOutput: unknown[] | null = null;
  private readonly doneItems = new Map<number, Record<string, unknown>>();
  private captureDegraded = false;
  private invalidArguments = false;
  private capsuleInvalid = false;

  constructor(options: OpenAIResponsesStreamTranslatorOptions) {
    if (options.segmentId.trim().length === 0) throw new Error("segmentId must be non-empty.");
    this.segmentId = options.segmentId;
    this.provider = options.provider ?? "openai";
  }

  translate(value: unknown): AssistantStreamEvent[] {
    const event = asRecord(value);
    if (!event || typeof event.type !== "string") {
      this.captureDegraded = true;
      return [];
    }
    switch (event.type) {
      case "response.created":
      case "response.in_progress":
        this.readResponse(event.response);
        return this.start();
      case "response.output_text.delta":
        return typeof event.delta === "string" && event.delta.length > 0
          ? [...this.start(), { type: "prose_delta", segmentId: this.segmentId, delta: event.delta }]
          : [];
      case "response.output_item.added":
        return this.itemAdded(event);
      case "response.function_call_arguments.delta":
        return this.argumentsDelta(event);
      case "response.output_item.done":
        return this.itemDone(event);
      case "response.completed":
      case "response.incomplete":
        this.finish(event.response);
        return this.start();
      case "response.failed":
        this.readResponse(event.response);
        throw streamError(asRecord(asRecord(event.response)?.error) ?? {});
      case "error":
        throw streamError(asRecord(event.error) ?? event);
      default:
        return [];
    }
  }

  finishEvents(): AssistantStreamEvent[] {
    if (this.ended) return [];
    this.ended = true;
    this.invalidArguments = [...this.calls.values()].some(
      (call) => !isJsonObject(call.argumentsText),
    );
    return [
      ...this.start(),
      { type: "segment_end", segmentId: this.segmentId },
      { type: "turn_end", status: "completed" },
    ];
  }

  /** The response id, which every event of one response repeats. */
  providerMessageKey(): string | undefined {
    return this.responseId;
  }

  metadata(): AssistantStreamMetadata {
    const replayCapsule = this.replayCapsule();
    const capabilities: ProviderTurnCapabilities = {
      ...RESPONSES_CAPABILITIES,
      ...(this.captureDegraded ? { captureOrder: "segment" as const } : {}),
      ...(this.invalidArguments || this.capsuleInvalid ? { coldReplay: "textual" as const } : {}),
    };
    const loweredReason = this.invalidArguments
      ? "tool_arguments_invalid"
      : this.capsuleInvalid
        ? "openai_replay_capsule_invalid"
        : this.captureDegraded
          ? "provider_chunk_invalid"
          : undefined;
    const replayEvidence: AssistantReplayEvidence = {
      tier: this.invalidArguments || this.capsuleInvalid ? "textual" : "structural",
      capabilities,
      ...(loweredReason === undefined ? {} : { loweredReason }),
    };
    return {
      usage: this.usageValue,
      stopReason: this.stopReason,
      replayCapsule,
      replayEvidence,
    };
  }

  private start(): AssistantStreamEvent[] {
    if (this.started) return [];
    this.started = true;
    return [{
      type: "segment_start",
      segmentId: this.segmentId,
      ...(this.responseId === undefined ? {} : { providerMessageId: this.responseId }),
    }];
  }

  private readResponse(value: unknown): void {
    const response = asRecord(value);
    if (!response) return;
    if (this.responseId === undefined && isNonEmptyString(response.id)) {
      this.responseId = response.id;
    }
    if (isNonEmptyString(response.model)) this.model = response.model;
  }

  private itemAdded(event: Record<string, unknown>): AssistantStreamEvent[] {
    const item = asRecord(event.item);
    const index = outputIndex(event.output_index);
    if (!item || index === null) {
      this.captureDegraded = true;
      return [];
    }
    if (item.type !== "function_call") return this.start();
    if (!isNonEmptyString(item.call_id) || !isNonEmptyString(item.name)) {
      this.captureDegraded = true;
      return [];
    }
    const declarationKey = `${this.segmentId}:tool:${index}`;
    this.calls.set(index, { declarationKey, argumentsText: "" });
    return [
      ...this.start(),
      {
        type: "tool_call_start",
        segmentId: this.segmentId,
        declarationKey,
        toolName: item.name,
      },
      {
        type: "tool_call_identity",
        declarationKey,
        toolCallId: item.call_id,
        correlation: "provider_id",
      },
    ];
  }

  private argumentsDelta(event: Record<string, unknown>): AssistantStreamEvent[] {
    const index = outputIndex(event.output_index);
    const call = index === null ? undefined : this.calls.get(index);
    if (!call || typeof event.delta !== "string") {
      this.captureDegraded = true;
      return [];
    }
    if (event.delta.length === 0) return [];
    call.argumentsText += event.delta;
    return [{ type: "tool_call_delta", declarationKey: call.declarationKey, argumentsDelta: event.delta }];
  }

  /**
   * Records the finished item for the capsule. A call whose arguments never streamed gets
   * them whole here, so the declaration is never left empty.
   */
  private itemDone(event: Record<string, unknown>): AssistantStreamEvent[] {
    const item = asRecord(event.item);
    const index = outputIndex(event.output_index);
    if (!item || index === null) {
      this.captureDegraded = true;
      return [];
    }
    this.doneItems.set(index, item);
    const call = this.calls.get(index);
    if (call && call.argumentsText.length === 0 && typeof item.arguments === "string") {
      call.argumentsText = item.arguments;
      return item.arguments.length > 0
        ? [{ type: "tool_call_delta", declarationKey: call.declarationKey, argumentsDelta: item.arguments }]
        : [];
    }
    return [];
  }

  private finish(value: unknown): void {
    const response = asRecord(value);
    this.readResponse(response);
    if (!response) return;
    if (Array.isArray(response.output)) this.finalOutput = response.output;
    this.usageValue = extractUsage(response.usage);
    if (response.status === "incomplete") {
      const reason = asRecord(response.incomplete_details)?.reason;
      this.stopReason = reason === "max_output_tokens" ? "max_tokens" : "unknown";
    } else {
      const output = this.finalOutput ?? [...this.doneItems.values()];
      this.stopReason = output.some((item) => asRecord(item)?.type === "function_call")
        ? "tool_use"
        : "end_turn";
    }
  }

  /**
   * The capsule, from the terminal response's `output` (or, failing that, the finished
   * items), or null when the response produced nothing to replay. Validated before it is
   * offered; a capsule that fails lowers replay to textual instead of being kept.
   */
  private replayCapsule(): OpenAIReplayCapsule | null {
    const output: Array<[number, Record<string, unknown>]> = this.finalOutput
      ? this.finalOutput.flatMap((item, position) => {
          const record = asRecord(item);
          return record ? [[position, record] as [number, Record<string, unknown>]] : [];
        })
      : [...this.doneItems.entries()].sort(([left], [right]) => left - right);
    const reasoningItems: OpenAIReplayCapsule["reasoningItems"] = [];
    const itemRefs: OpenAIOutputItemRef[] = [];
    for (const [position, item] of output) {
      if (item.type === "reasoning") {
        reasoningItems.push({ position, item: reasoningItem(item) });
      } else if (item.type === "message" && isNonEmptyString(item.id)) {
        const phase = item.phase === "commentary" || item.phase === "final_answer" ? item.phase : null;
        itemRefs.push({ position, type: "message", id: item.id, ...(phase ? { phase } : {}) });
      } else if (
        item.type === "function_call" &&
        isNonEmptyString(item.id) &&
        isNonEmptyString(item.call_id)
      ) {
        itemRefs.push({ position, type: "function_call", id: item.id, callId: item.call_id });
      }
    }
    if (reasoningItems.length === 0 && itemRefs.length === 0) return null;
    const candidate: OpenAIReplayCapsule = {
      provider: this.provider,
      version: 1,
      model: this.model ?? "unknown",
      reasoningItems,
      itemRefs,
    };
    if (!validateProviderReplayCapsule(candidate).ok) {
      this.capsuleInvalid = true;
      return null;
    }
    return candidate;
  }
}

/** A reasoning item cut to the fields the capsule keeps; anything else fails validation. */
function reasoningItem(item: Record<string, unknown>): OpenAIReasoningItem {
  return {
    type: "reasoning",
    id: item.id as string,
    encrypted_content: item.encrypted_content as string,
    summary: (item.summary ?? []) as OpenAIReasoningItem["summary"],
    content: (item.content ?? []) as OpenAIReasoningItem["content"],
  };
}

function streamError(error: Record<string, unknown>): ApiHttpError {
  const text = (key: string) => (typeof error[key] === "string" ? error[key] : null);
  return new ApiHttpError(
    200,
    text("message") ?? "OpenAI ended the response with an error.",
    text("code"),
    text("param"),
    error.type === "error" ? null : text("type"),
  );
}

/**
 * OpenAI's `input_tokens` includes cached reads and cache writes; the plugin's usage counts
 * them apart (the Anthropic convention its context total adds back up), so ordinary input is
 * `input_tokens - cached_tokens - cache_write_tokens`, as OpenAI's caching guide computes it.
 */
function extractUsage(value: unknown): UsageResult | null {
  const usage = asRecord(value);
  if (!usage) return null;
  const input = numberOr0(usage.input_tokens);
  const output = numberOr0(usage.output_tokens);
  const details = asRecord(usage.input_tokens_details);
  const cached = numberOr0(details?.cached_tokens);
  const written = numberOr0(details?.cache_write_tokens);
  if (input === 0 && output === 0) return null;
  return {
    inputTokens: Math.max(0, input - cached - written),
    outputTokens: output,
    ...(written > 0 ? { cacheCreationInputTokens: written } : {}),
    ...(cached > 0 ? { cacheReadInputTokens: cached } : {}),
  };
}

function numberOr0(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function outputIndex(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
}

function isJsonObject(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
