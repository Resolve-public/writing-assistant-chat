import type { Message, OpenAIContentPart, OpenAIReplayCapsule } from "../shared/types";
import type { ChatRequest, ChatTurn } from "../shared/chatRequest";
import { RESPONSES_TOOL_NAMESPACE } from "../tools/formatters/responses";
import { buildOpenAICompatibleMessages } from "./buildOpenAICompatibleMessages";

/** One item of a Responses `input` array. Opaque to everything but this builder and the API. */
export type ResponsesInputItem = Record<string, unknown>;

/**
 * Build a Responses API `input` from a chat request.
 *
 * Everything but assistant turns comes from the shared OpenAI-compatible message builder, so
 * the system prompt, attachments, the live context tail and tool-result images are placed by
 * the same rules as on Chat Completions; this only changes their wire shape. The system
 * prompt becomes a leading `developer` message (RFC-0019 decision 21).
 *
 * Assistant turns are rebuilt from the turn itself. OpenAI asks for each response's output
 * items back in their original order, reasoning included, when history is managed by the
 * client. When the turn carries an OpenAI capsule whose item references match the turn's
 * prose and calls, every item is restored exactly as returned: reasoning items verbatim, and
 * messages and calls with their item ids and `phase`. Otherwise (another provider's history,
 * a turn from before this client, or a capsule that no longer matches) the turn is sent as
 * plain items without ids, and the model loses that turn's reasoning, not the conversation.
 */
export function buildResponsesInput(request: ChatRequest): ResponsesInputItem[] {
  const assistantTurns = request.messages.filter((turn) => turn.role === "assistant");
  let assistantIndex = 0;
  const input: ResponsesInputItem[] = [];
  for (const message of buildOpenAICompatibleMessages(request)) {
    if (message.role === "system") {
      input.push({ role: "developer", content: textOf(message.content) });
    } else if (message.role === "user") {
      input.push({ role: "user", content: userParts(message.content) });
    } else if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id ?? "",
        output: textOf(message.content),
      });
    } else {
      // The shared builder emits exactly one assistant message per assistant turn, in order.
      const turn = assistantTurns[assistantIndex];
      assistantIndex += 1;
      input.push(...assistantItems(turn ? turnItems(turn) : messageItems(message), turn));
    }
  }
  return input;
}

/** What the plugin holds of one assistant emission, in order: prose runs and calls. */
type TurnItem =
  | { kind: "message"; text: string }
  | { kind: "function_call"; callId: string; name: string; arguments: string };

function turnItems(turn: ChatTurn): TurnItem[] {
  const items: TurnItem[] = [];
  if (turn.assistantContent) {
    for (const item of turn.assistantContent) {
      if (item.type === "prose") {
        if (item.text.length === 0) continue;
        const last = items[items.length - 1];
        if (last?.kind === "message") last.text += item.text;
        else items.push({ kind: "message", text: item.text });
      } else {
        items.push({
          kind: "function_call",
          callId: item.toolCallId,
          name: item.toolName,
          arguments: item.toolArguments,
        });
      }
    }
    return items;
  }
  if (turn.content) items.push({ kind: "message", text: turn.content });
  for (const call of turn.toolCalls ?? []) {
    items.push({
      kind: "function_call",
      callId: call.id,
      name: call.name,
      arguments: JSON.stringify(call.arguments),
    });
  }
  return items;
}

function messageItems(message: Message): TurnItem[] {
  const items: TurnItem[] = [];
  const text = textOf(message.content);
  if (text) items.push({ kind: "message", text });
  for (const call of message.tool_calls ?? []) {
    items.push({
      kind: "function_call",
      callId: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
    });
  }
  return items;
}

function assistantItems(items: TurnItem[], turn: ChatTurn | undefined): ResponsesInputItem[] {
  // Which Responses provider the capsule came from is the request gate's question
  // (`prepareApiMessages` attaches a capsule only to its own provider); here either kind
  // restores the items.
  const held = turn?.providerReplayCapsule;
  const capsule = held?.provider === "openai" || held?.provider === "chatgpt" ? held : null;
  if (capsule && capsuleMatches(capsule, items)) return restoredItems(capsule, items);
  return items.map(plainItem);
}

/** The capsule describes this turn: same item kinds in the same order, same call ids. */
function capsuleMatches(capsule: OpenAIReplayCapsule, items: TurnItem[]): boolean {
  if (capsule.itemRefs.length !== items.length) return false;
  return capsule.itemRefs.every((ref, index) => {
    const item = items[index];
    if (ref.type !== item.kind) return false;
    return ref.type !== "function_call" || (item.kind === "function_call" && ref.callId === item.callId);
  });
}

function restoredItems(capsule: OpenAIReplayCapsule, items: TurnItem[]): ResponsesInputItem[] {
  const placed: Array<{ position: number; item: ResponsesInputItem }> = [
    ...capsule.reasoningItems.map(({ position, item }) => ({
      position,
      item: structuredClone(item),
    })),
    ...capsule.itemRefs.map((ref, index) => {
      const item = items[index];
      if (ref.type === "message" && item.kind === "message") {
        return {
          position: ref.position,
          item: {
            type: "message",
            id: ref.id,
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: item.text, annotations: [], logprobs: [] }],
            ...(ref.phase ? { phase: ref.phase } : {}),
          },
        };
      }
      return {
        position: ref.position,
        item: { ...plainItem(item), id: ref.id, status: "completed" },
      };
    }),
  ];
  return placed.sort((a, b) => a.position - b.position).map(({ item }) => item);
}

function plainItem(item: TurnItem): ResponsesInputItem {
  if (item.kind === "message") return { role: "assistant", content: item.text };
  return {
    type: "function_call",
    call_id: item.callId,
    name: item.name,
    namespace: RESPONSES_TOOL_NAMESPACE,
    arguments: item.arguments,
  };
}

function userParts(content: Message["content"]): ResponsesInputItem[] {
  if (typeof content === "string") return [{ type: "input_text", text: content }];
  return (content ?? []).map((part: OpenAIContentPart) =>
    part.type === "text"
      ? { type: "input_text", text: part.text }
      : { type: "input_image", image_url: part.image_url.url },
  );
}

function textOf(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return (content ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n");
}
