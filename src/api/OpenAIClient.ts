import type { Message, SamplingParams } from "../shared/types";
import type { ChatRequest } from "../shared/chatRequest";
import type { ChatClient } from "./chatClient";
import type {
  CompletionResult,
  UsageResult,
  StopReason,
} from "./usageTypes";
import type {
  AssistantStreamAttemptContext,
  AssistantStreamRun,
} from "./assistantStreamRun";
import { createLinkedAbort } from "./assistantStreamRuntime";
import type { ToolCall } from "../tools/types";
import { formatOpenAITools } from "../tools/formatters/openai";
import type { CredentialResolver } from "../providers/credentials";
import { MissingCredentialError } from "../providers/credentials";
import { normalizeModelList } from "./modelNormalization";
import { requestJson } from "./httpTransport";
import { generateId } from "../utils";
import { isRecord, parseToolArguments } from "./parsing";
import { streamFetch } from "./streamingTransport";
import type { OpenAITool } from "../tools/formatters/openai";
import type { OpenAIRequestFacts } from "../providers/catalog";
import { getOpenAIRequestFacts } from "../providers/catalog";
import { buildOpenAIChatPayload, chatReasoningEfforts } from "./buildOpenAIChatPayload";
import { ApiHttpError } from "./apiHttpError";
import { OpenAICompatibleStreamTranslator } from "./openAICompatibleStreamTranslator";
import {
  CaptureFrameQueue,
  createAssistantCaptureStream,
} from "./assistantCaptureStream";
import { buildOpenAICompatibleMessages } from "./buildOpenAICompatibleMessages";

export interface OpenAIModelListResult {
  models: Array<{ id: string; name: string }>;
}

export class OpenAIClient implements ChatClient {
  /**
   * Takes a resolver rather than a key, and builds headers per request rather than
   * once in the constructor: the client outlives the credential, since `GraphService`
   * builds one in `configure()` and keeps it, and the user can delete the secret from
   * Obsidian's Keychain tab at any moment (ADR-0039).
   */
  /**
   * Models that refused `parallel_tool_calls` during this client's life (o3 does, and the
   * catalog feed cannot say which others will). Their later requests leave the field out
   * from the start instead of failing once each.
   */
  private readonly rejectsParallelToolCalls = new Set<string>();

  constructor(
    private readonly resolveApiKey: CredentialResolver,
    private readonly baseUrl: string,
    private readonly lookupFacts: (modelId: string) => OpenAIRequestFacts | null =
      getOpenAIRequestFacts,
  ) {}

  /**
   * Headers for one request. A key deleted after the client was built fails the same
   * way as one that was never linked.
   */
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
    if (!models) {
      throw new Error("OpenAI returned an unexpected model list response.");
    }
    return models.map((m) => ({ id: m.id, name: m.displayName }));
  }

  async complete(
    request: ChatRequest,
    model: string,
    params: SamplingParams,
    signal?: AbortSignal,
  ): Promise<CompletionResult> {
    const messages = this.buildMessages(request);
    const openAITools = request.tools?.length
      ? formatOpenAITools(request.tools)
      : undefined;
    const facts = this.lookupFacts(model);
    const send = () => requestJson(
      "POST",
      this.baseUrl,
      "/chat/completions",
      false,
      this.buildBody(model, messages, params, facts, false, openAITools),
      signal,
      this.requestHeaders(),
    );

    let json: unknown;
    try {
      try {
        json = await send();
      } catch (error) {
        if (!this.shouldResendWithoutParallel(error, model, openAITools)) throw error;
        json = await send();
      }
    } catch (error) {
      throw decorateOpenAIChatError(error, errorContext(facts, openAITools));
    }
    if (!isRecord(json)) {
      throw new Error("OpenAI returned an invalid chat completion response.");
    }

    const choice = (json.choices as Array<Record<string, unknown>>)?.[0];
    const message = choice?.message as Record<string, unknown> | undefined;
    const text = (typeof message?.content === "string" ? message.content : "") ?? "";

    const toolCalls = extractToolCalls(message);
    const usage = extractUsage(json);
    const stopReason = mapOpenAIStopReason(choice?.finish_reason as string | undefined);

    return { text, usage, toolCalls, stopReason };
  }

  stream(
    request: ChatRequest,
    model: string,
    params: SamplingParams,
    attempt: AssistantStreamAttemptContext,
  ): AssistantStreamRun {
    const messages = this.buildMessages(request);
    const openAITools = request.tools?.length
      ? formatOpenAITools(request.tools)
      : undefined;
    const url = `${this.baseUrl}/chat/completions`;
    const facts = this.lookupFacts(model);
    const headers = this.requestHeaders();

    const translator = new OpenAICompatibleStreamTranslator({
      segmentId: `segment-${generateId()}`,
      provider: "openai",
    });
    // One chunk becomes one capture batch. A tool call whose provider ID arrives
    // on a later chunk therefore stays a later identity-only batch, rather than
    // being folded back into the batch that declared it.
    const frames = new CaptureFrameQueue(translator);
    const transport = createLinkedAbort(attempt);
    const open = () => streamFetch(
      url,
      this.buildBody(model, messages, params, facts, true, openAITools),
      transport.signal,
      headers,
      undefined,
      frames.onPayload,
    );
    const rawStream = this.streamWithParallelResend(open(), open, model, openAITools);

    return createAssistantCaptureStream(rawStream, frames, translator, {
      attempt,
      provider: "openai",
      abort: () => {
        transport.abort();
        transport.release();
      },
      decorateError: (error) => decorateOpenAIChatError(error, errorContext(facts, openAITools)),
    });
  }

  private buildMessages(request: ChatRequest): Message[] {
    return buildOpenAICompatibleMessages(request);
  }

  /** The body for one attempt; read per attempt so a resend sees the updated set. */
  private buildBody(
    model: string,
    messages: Message[],
    params: SamplingParams,
    facts: OpenAIRequestFacts | null,
    stream: boolean,
    tools: OpenAITool[] | undefined,
  ): string {
    return buildOpenAIChatPayload(model, messages, params, facts, {
      stream,
      tools,
      omitParallelToolCalls: this.rejectsParallelToolCalls.has(model),
    });
  }

  /**
   * Whether a failed attempt was the model refusing `parallel_tool_calls`, judged on the
   * API's structured `code` and `param` only. Records the model, so the caller's resend
   * and every later request leave the field out. True at most once per model.
   */
  private shouldResendWithoutParallel(
    error: unknown,
    model: string,
    tools: OpenAITool[] | undefined,
  ): boolean {
    if (!tools || this.rejectsParallelToolCalls.has(model)) return false;
    if (!(error instanceof ApiHttpError) || error.status !== 400) return false;
    if (error.code !== "unsupported_parameter" || error.param !== "parallel_tool_calls") {
      return false;
    }
    this.rejectsParallelToolCalls.add(model);
    return true;
  }

  /**
   * The stream with the same one-time resend. The first attempt is opened by the caller,
   * at request time; the resend opens a fresh one. The refusal is an HTTP 400, which
   * arrives before any data, so the resend never follows a partial answer.
   */
  private async *streamWithParallelResend(
    first: AsyncGenerator<string>,
    open: () => AsyncGenerator<string>,
    model: string,
    tools: OpenAITool[] | undefined,
  ): AsyncGenerator<string> {
    try {
      yield* first;
    } catch (error) {
      if (!this.shouldResendWithoutParallel(error, model, tools)) throw error;
      yield* open();
    }
  }
}

function errorContext(
  facts: OpenAIRequestFacts | null,
  tools: OpenAITool[] | undefined,
): OpenAIChatErrorContext {
  return {
    hadTools: tools !== undefined,
    acceptsNone: chatReasoningEfforts(facts).includes("none"),
  };
}

export interface OpenAIChatErrorContext {
  /** The request carried the plugin's tool definitions. */
  hadTools: boolean;
  /** The model's catalog list has `none`, so reasoning can be set to Off for it. */
  acceptsNone: boolean;
}

const OPENAI_BILLING_URL = "https://platform.openai.com/settings/organization/billing/";

/**
 * Turns the Chat Completions refusals the request body cannot avoid into actionable
 * messages, keeping the API's own message first (as `decorateJinjaTemplateError` does
 * for LM Studio). Matched on the structured `code` and `param`, and on message text only
 * for the tools refusal, which OpenAI sends with `code: null`. The result stays an
 * {@link ApiHttpError}, so retry classification still sees the status and code.
 */
export function decorateOpenAIChatError(error: unknown, context: OpenAIChatErrorContext): unknown {
  if (!(error instanceof ApiHttpError)) return error;
  const remedy = openAIChatRemedy(error, context);
  if (remedy === null) return error;
  return new ApiHttpError(
    error.status,
    `${error.message}\n\n${remedy}`,
    error.code,
    error.param,
    error.type,
  );
}

function openAIChatRemedy(error: ApiHttpError, context: OpenAIChatErrorContext): string | null {
  const outOfCredit =
    error.code === "insufficient_quota" ||
    error.code === "credit_balance_exhausted" ||
    error.type === "insufficient_quota";
  if (outOfCredit) {
    return (
      "Your OpenAI account has no API credit left. Add credit at " +
      `${OPENAI_BILLING_URL} and try again.`
    );
  }
  if (error.status === 404 && error.param === "model" && /responses/i.test(error.message)) {
    return (
      "OpenAI serves this model only on its Responses API, which this provider does not " +
      "use yet. Pick another model."
    );
  }
  const toolsWithReasoning =
    context.hadTools &&
    error.param === "reasoning_effort" &&
    /function tools/i.test(error.message);
  if (toolsWithReasoning) {
    return context.acceptsNone
      ? "This model cannot call tools while it reasons on the API this provider uses. " +
          "Set reasoning to Off for this model, or turn off Agentic mode (wrench icon)."
      : "This model cannot call tools on the API this provider uses, and its reasoning " +
          "cannot be turned off. To chat with it, turn off Agentic mode (wrench icon). " +
          "Tools on this model need OpenAI's Responses API, which this provider does not " +
          "use yet.";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractToolCalls(message: Record<string, unknown> | undefined): ToolCall[] | null {
  const rawToolCalls = message?.tool_calls as Array<Record<string, unknown>> | undefined;
  if (!rawToolCalls || rawToolCalls.length === 0) return null;

  const toolCalls: ToolCall[] = [];
  for (const tc of rawToolCalls) {
    const fn = tc.function as Record<string, unknown> | undefined;
    if (fn) {
      toolCalls.push({
        id: (tc.id as string) ?? "",
        name: (fn.name as string) ?? "",
        // Malformed args surface as {} so the loop returns a self-correcting
        // validation error on the timeline step, rather than dropping the call.
        arguments: parseToolArguments(fn.arguments as string),
      });
    }
  }
  return toolCalls.length > 0 ? toolCalls : null;
}

function extractUsage(json: Record<string, unknown>): UsageResult | null {
  const rawUsage = json.usage as Record<string, unknown> | undefined;
  if (!rawUsage) return null;

  const inputTokens = typeof rawUsage.prompt_tokens === "number" ? rawUsage.prompt_tokens : 0;
  const outputTokens = typeof rawUsage.completion_tokens === "number" ? rawUsage.completion_tokens : 0;
  if (inputTokens > 0 || outputTokens > 0) {
    return { inputTokens, outputTokens };
  }
  return null;
}

function mapOpenAIStopReason(raw: string | undefined): StopReason {
  switch (raw) {
    case "stop": return "end_turn";
    case "tool_calls": return "tool_use";
    case "length": return "max_tokens";
    default: return "unknown";
  }
}

