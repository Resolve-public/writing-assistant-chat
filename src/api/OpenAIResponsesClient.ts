import type { SamplingParams } from "../shared/types";
import type { ChatRequest } from "../shared/chatRequest";
import type { ChatClient } from "./chatClient";
import type { AssistantStreamEvent, CompletionResult } from "./usageTypes";
import type { AssistantStreamAttemptContext, AssistantStreamRun } from "./assistantStreamRun";
import type { ChatGptSession, CredentialResolver } from "../providers/credentials";
import type { OpenAIRequestFacts } from "../providers/catalog";
import type { ToolCall } from "../tools/types";
import { getOpenAIRequestFacts } from "../providers/catalog";
import { MissingCredentialError } from "../providers/credentials";
import { parseChatGptModels } from "../services/chatgpt/models";
import { formatResponsesTools } from "../tools/formatters/responses";
import { generateId } from "../utils";
import { createLinkedAbort, detachedAttemptContext } from "./assistantStreamRuntime";
import { CaptureFrameQueue, createAssistantCaptureStream } from "./assistantCaptureStream";
import { buildResponsesInput } from "./buildResponsesInput";
import { buildResponsesPayload, responsesReasoningEfforts } from "./buildResponsesPayload";
import { requestJson } from "./httpTransport";
import { normalizeModelList } from "./modelNormalization";
import { decorateChatGptPlanError } from "./chatGptPlanErrors";
import { decorateOpenAIChatError } from "./OpenAIClient";
import {
  OpenAIResponsesStreamTranslator,
  responsesStreamPacer,
} from "./openAIResponsesStreamTranslator";
import { parseToolArguments } from "./parsing";
import { streamFetch, streamNode } from "./streamingTransport";

/**
 * How a request authorizes. A key is synchronous, so a missing key fails before the
 * transport is touched; the ChatGPT plan's bearer is async, because it may refresh first.
 */
export type ResponsesAuth =
  | { kind: "sync"; headers(): Record<string, string> }
  | { kind: "async"; headers(): Promise<Record<string, string>> };

/**
 * What differs between the two providers on the Responses API (RFC-0019 decisions 19
 * and 20): who authorizes, which facts describe a model, whether `max_output_tokens` is
 * accepted, how the model list reads, and what an error means.
 */
export interface ResponsesProfile {
  /** The provider the replay capsule is tagged with, so it replays only there. */
  provider: "openai" | "chatgpt";
  baseUrl: string;
  auth: ResponsesAuth;
  lookupFacts(modelId: string): OpenAIRequestFacts | null;
  /** The plan route refuses `max_output_tokens`, as it does sampling parameters. */
  acceptsMaxOutputTokens: boolean;
  /**
   * Send through Node's HTTP stack instead of the renderer's `fetch`. The plan route's
   * admitted replies carry no `Access-Control-Allow-Origin`, so the renderer refuses to
   * read them (measured in the app, 2026-12-11), though the API-key route's do.
   */
  bypassCors: boolean;
  parseModelList(payload: unknown): Array<{ id: string; name: string }> | null;
  /** Extra meaning for an error, applied after the generic OpenAI remedies. */
  decorateError?(error: unknown): unknown;
}

/** The `openai` provider at OpenAI's own address, with a key from the keychain. */
export function apiKeyResponsesProfile(
  resolveApiKey: CredentialResolver,
  baseUrl: string,
  lookupFacts: (modelId: string) => OpenAIRequestFacts | null = getOpenAIRequestFacts,
): ResponsesProfile {
  return {
    provider: "openai",
    baseUrl,
    // A resolver rather than a key, read per request: the client outlives the credential,
    // which the user can delete at any moment (ADR-0039).
    auth: {
      kind: "sync",
      headers: () => {
        const apiKey = resolveApiKey();
        if (!apiKey) throw new MissingCredentialError("OpenAI");
        return { "Authorization": `Bearer ${apiKey}` };
      },
    },
    lookupFacts,
    acceptsMaxOutputTokens: true,
    bypassCors: false,
    parseModelList: (payload) =>
      normalizeModelList(payload, "openai")?.map((m) => ({ id: m.id, name: m.displayName })) ??
      null,
  };
}

/** The `chatgpt` provider: the user's plan through Sign in with ChatGPT (RFC-0019). */
export function chatGptPlanResponsesProfile(session: ChatGptSession): ResponsesProfile {
  return {
    provider: "chatgpt",
    // The plan route exists only on the API host.
    baseUrl: "https://api.openai.com/v1",
    auth: {
      kind: "async",
      headers: async () => ({ "Authorization": `Bearer ${await session.bearer()}` }),
    },
    lookupFacts: (modelId) => session.requestFacts(modelId),
    acceptsMaxOutputTokens: false,
    bypassCors: true,
    parseModelList: (payload) =>
      parseChatGptModels(payload)?.map((m) => ({ id: m.modelId, name: m.name })) ?? null,
    decorateError: (error) =>
      decorateChatGptPlanError(error, () => void session.markAccessRemoved()),
  };
}

/**
 * The Responses API client, for the `openai` provider at OpenAI's default address (a
 * custom base URL keeps {@link ./OpenAIClient.OpenAIClient}, since a gateway may not speak
 * Responses) and for the `chatgpt` provider; a {@link ResponsesProfile} holds what differs.
 *
 * Stateless (`store: false`): the plugin's transcript is the context authority, and each
 * request carries the history it needs, including the encrypted reasoning and item ids the
 * replay capsule kept, so a reasoning model keeps its reasoning across tool rounds and turns.
 * `complete()` drains `stream()`, so there is one request path.
 */
export class OpenAIResponsesClient implements ChatClient {
  constructor(private readonly profile: ResponsesProfile) {}

  async listModels(signal?: AbortSignal): Promise<Array<{ id: string; name: string }>> {
    const auth = this.profile.auth;
    const headers = auth.kind === "sync" ? auth.headers() : await auth.headers();
    const payload = await requestJson(
      "GET", this.profile.baseUrl, "/models", this.profile.bypassCors, undefined, signal, headers,
    );
    const models = this.profile.parseModelList(payload);
    if (!models) throw new Error("OpenAI returned an unexpected model list response.");
    return models;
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
      detachedAttemptContext(`${this.profile.provider}-complete-${generateId()}`, signal),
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
    const profile = this.profile;
    const facts = profile.lookupFacts(model);
    const tools = request.tools?.length ? formatResponsesTools(request.tools) : undefined;
    const sent = profile.acceptsMaxOutputTokens ? params : { ...params, maxTokens: null };
    const body = buildResponsesPayload(model, buildResponsesInput(request), sent, facts, {
      tools,
      ...(request.promptCacheKey ? { promptCacheKey: request.promptCacheKey } : {}),
    });
    // A key is read now, so a missing one fails before the transport; the plan's bearer
    // is awaited inside the stream, where a failed refresh surfaces as a stream error.
    const auth = profile.auth;
    let readHeaders: () => Promise<Record<string, string>>;
    if (auth.kind === "sync") {
      const headers = auth.headers();
      readHeaders = () => Promise.resolve(headers);
    } else {
      readHeaders = () => auth.headers();
    }
    const errorContext = {
      hadTools: tools !== undefined,
      acceptsNone: responsesReasoningEfforts(facts).includes("none"),
    };

    const translator = new OpenAIResponsesStreamTranslator({
      segmentId: `segment-${generateId()}`,
      provider: profile.provider,
    });
    const frames = new CaptureFrameQueue(translator);
    const transport = createLinkedAbort(attempt);
    const rawStream = (async function* () {
      const headers = await readHeaders();
      const transportStream = profile.bypassCors ? streamNode : streamFetch;
      yield* transportStream(
        `${profile.baseUrl}/responses`,
        body,
        transport.signal,
        headers,
        responsesStreamPacer,
        frames.onPayload,
      );
    })();

    return createAssistantCaptureStream(rawStream, frames, translator, {
      attempt,
      provider: profile.provider,
      abort: () => {
        transport.abort();
        transport.release();
      },
      decorateError: (error) => {
        const decorated = decorateOpenAIChatError(error, errorContext);
        return profile.decorateError ? profile.decorateError(decorated) : decorated;
      },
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
