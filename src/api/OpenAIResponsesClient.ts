import type { SamplingParams } from "../shared/types";
import type { ChatRequest } from "../shared/chatRequest";
import type { ChatClient } from "./chatClient";
import type { AssistantStreamEvent, CompletionResult } from "./usageTypes";
import type { AssistantStreamAttemptContext, AssistantStreamRun } from "./assistantStreamRun";
import type { CredentialResolver } from "../providers/credentials";
import type { OpenAIRequestFacts } from "../providers/catalog";
import type { ToolCall } from "../tools/types";
import { getOpenAIRequestFacts } from "../providers/catalog";
import { MissingCredentialError } from "../providers/credentials";
import { formatResponsesTools } from "../tools/formatters/responses";
import { generateId } from "../utils";
import { createLinkedAbort, detachedAttemptContext } from "./assistantStreamRuntime";
import { CaptureFrameQueue, createAssistantCaptureStream } from "./assistantCaptureStream";
import { buildResponsesInput } from "./buildResponsesInput";
import { buildResponsesPayload, responsesReasoningEfforts } from "./buildResponsesPayload";
import { requestJson } from "./httpTransport";
import { normalizeModelList } from "./modelNormalization";
import { decorateOpenAIChatError } from "./OpenAIClient";
import {
  OpenAIResponsesStreamTranslator,
  responsesStreamPacer,
} from "./openAIResponsesStreamTranslator";
import { parseToolArguments } from "./parsing";
import { streamFetch } from "./streamingTransport";

/**
 * The `openai` provider on OpenAI's Responses API, used for the default OpenAI address
 * (RFC-0019 decision 19; a custom base URL keeps {@link ./OpenAIClient.OpenAIClient}, since a
 * gateway may not speak Responses).
 *
 * Stateless (`store: false`): the plugin's transcript is the context authority, and each
 * request carries the history it needs, including the encrypted reasoning and item ids the
 * replay capsule kept, so a reasoning model keeps its reasoning across tool rounds and turns.
 * `complete()` drains `stream()`, so there is one request path.
 */
export class OpenAIResponsesClient implements ChatClient {
  /**
   * Takes a resolver rather than a key, and builds headers per request: the client outlives
   * the credential, which the user can delete at any moment (ADR-0039).
   */
  constructor(
    private readonly resolveApiKey: CredentialResolver,
    private readonly baseUrl: string,
    private readonly lookupFacts: (modelId: string) => OpenAIRequestFacts | null =
      getOpenAIRequestFacts,
  ) {}

  private requestHeaders(): Record<string, string> {
    const apiKey = this.resolveApiKey();
    if (!apiKey) throw new MissingCredentialError("OpenAI");
    return { "Authorization": `Bearer ${apiKey}` };
  }

  async listModels(signal?: AbortSignal): Promise<Array<{ id: string; name: string }>> {
    const payload = await requestJson(
      "GET", this.baseUrl, "/models", false, undefined, signal, this.requestHeaders(),
    );
    const models = normalizeModelList(payload, "openai");
    if (!models) throw new Error("OpenAI returned an unexpected model list response.");
    return models.map((m) => ({ id: m.id, name: m.displayName }));
  }

  async complete(
    request: ChatRequest,
    model: string,
    params: SamplingParams,
    signal?: AbortSignal,
  ): Promise<CompletionResult> {
    const run = this.stream(
      request,
      model,
      params,
      detachedAttemptContext(`openai-complete-${generateId()}`, signal),
    );
    const events: AssistantStreamEvent[] = [];
    for await (const batch of run.events) events.push(...batch.facts);
    const toolCalls = collectToolCalls(events);
    return {
      text: events.flatMap((event) => (event.type === "prose_delta" ? [event.delta] : [])).join(""),
      usage: await run.usage,
      toolCalls: toolCalls.length > 0 ? toolCalls : null,
      stopReason: await run.stopReason,
    };
  }

  stream(
    request: ChatRequest,
    model: string,
    params: SamplingParams,
    attempt: AssistantStreamAttemptContext,
  ): AssistantStreamRun {
    const facts = this.lookupFacts(model);
    const tools = request.tools?.length ? formatResponsesTools(request.tools) : undefined;
    const body = buildResponsesPayload(model, buildResponsesInput(request), params, facts, {
      tools,
      ...(request.promptCacheKey ? { promptCacheKey: request.promptCacheKey } : {}),
    });
    const headers = this.requestHeaders();
    const errorContext = {
      hadTools: tools !== undefined,
      acceptsNone: responsesReasoningEfforts(facts).includes("none"),
    };

    const translator = new OpenAIResponsesStreamTranslator({
      segmentId: `segment-${generateId()}`,
    });
    const frames = new CaptureFrameQueue(translator);
    const transport = createLinkedAbort(attempt);
    const rawStream = streamFetch(
      `${this.baseUrl}/responses`,
      body,
      transport.signal,
      headers,
      responsesStreamPacer,
      frames.onPayload,
    );

    return createAssistantCaptureStream(rawStream, frames, translator, {
      attempt,
      provider: "openai",
      abort: () => {
        transport.abort();
        transport.release();
      },
      decorateError: (error) => decorateOpenAIChatError(error, errorContext),
    });
  }
}

/** Folds the stream's call declarations back into whole calls, in declaration order. */
function collectToolCalls(events: AssistantStreamEvent[]): ToolCall[] {
  const calls = new Map<string, { id: string; name: string; argumentsText: string }>();
  for (const event of events) {
    if (event.type === "tool_call_start") {
      calls.set(event.declarationKey, { id: "", name: event.toolName ?? "", argumentsText: "" });
    } else if (event.type === "tool_call_delta") {
      const call = calls.get(event.declarationKey);
      if (!call) continue;
      call.name += event.nameDelta ?? "";
      call.argumentsText += event.argumentsDelta ?? "";
    } else if (event.type === "tool_call_identity") {
      const call = calls.get(event.declarationKey);
      if (call) call.id = event.toolCallId;
    }
  }
  return [...calls.values()].map((call) => ({
    id: call.id,
    name: call.name,
    // Malformed arguments surface as {} so the caller sees a self-correcting validation
    // error rather than a dropped call, as on the other providers.
    arguments: parseToolArguments(call.argumentsText),
  }));
}
