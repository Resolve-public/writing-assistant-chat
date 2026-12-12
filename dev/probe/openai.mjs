// What OpenAI accepts from the API-key provider, model by model, measured rather than read off a
// docs page. Two suites, chosen at the first question:
//
// - Responses API (RFC-0019 gate 1): the body the shared Responses client will send, one field per
//   probe, so its per-model allow-list rests on a record. The record becomes the client's fixtures.
// - Chat Completions: the body the shipped provider sends today beside a corrected one, so a fix to
//   the shipped provider rests on the same kind of record.
// - Responses, capture (the Responses client plan, Stage 0): full raw event streams kept as fixture
//   material, reasoning item sizes and positions, reasoning replayed across turns and across
//   models, temperature with an effort, an image in a tool result, and a resend after a credit
//   refusal. Unlike the other suites its record keeps the output items and every event payload.
//
// - Model list only (the account model discovery plan, Stage 0): the account's whole model list
//   against the catalog, how the catalog's rules would treat each model the catalog lacks, and no
//   model request at all, so it costs nothing.
//
// Each probe is sent once to each catalog model the account can reach.
//
//   npm run probe:openai
//
// The key is asked for with the input hidden, or taken from OPENAI_API_KEY when that is set. It is
// held in memory for the run and is never written to disk or printed. Results go to
// dev/probe/out/, which is ignored by git.
//
// Every request is small. The prompts are a few dozen tokens and every request carries an output
// cap (`max_output_tokens`, or `max_completion_tokens` on Chat Completions), so the most a request can cost is that cap at the model's output price.
// Reasoning tokens count toward the cap, so a capped reasoning request ends `incomplete`, which
// still answers the question asked: the field was accepted.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createTerminal, isTerminalClosed } from "../driver/lib/picker.mjs";
import { EXCLUDED_MODEL_IDS, PROVIDER_PATTERNS } from "../../scripts/catalogSync.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const OUT_DIR = join(HERE, "out");
const API = "https://api.openai.com/v1";
/** The first menu's choice that lists the account's models and sends nothing else. */
const LISTING_ONLY = Symbol("listing only");

/** Enough for a one-word answer; reasoning models usually spend it thinking and end incomplete. */
const TEXT_CAP = 64;
/** Enough room for a reasoning model to reach the tool call the replay probe needs. */
const TOOL_CAP = 1024;
const REQUEST_TIMEOUT_MS = 180_000;
const MODELS_IN_FLIGHT = 4;
const RATE_LIMIT_RETRIES = 4;

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

// Invented content of the same shape the plugin sends: a developer message standing in for the
// system prompt, a user turn, and a vault-lookup tool. No vault text.
const DEVELOPER = "You are a writing assistant inside a note-taking app. Answer briefly.";
const TEXT_TURN = "Reply with the single word: ready.";
const TOOL_TURN =
  "Use the read_note tool to open the note titled 'Harbour Lights', then summarise it in one line.";

const READ_NOTE = {
  type: "function",
  name: "read_note",
  description: "Read a note from the vault by its title.",
  parameters: {
    type: "object",
    properties: { title: { type: "string", description: "The note's title." } },
    required: ["title"],
    additionalProperties: false,
  },
};

const VAULT_NAMESPACE = {
  type: "namespace",
  name: "vault",
  description: "Tools that read the user's notes.",
  tools: [READ_NOTE],
};

// A turn a reasoning model plans before answering, so a summary has something to summarise.
const THINKING_TURN =
  "A story has three chapters. The detective appears in chapter 3 but solves a crime from " +
  "chapter 1. Suggest, in two sentences, where to plant the first clue and why.";

const NOTE_RESULT = "Harbour Lights: a lighthouse keeper waits for a ship that never arrives.";

function textInput() {
  return [
    { role: "developer", content: DEVELOPER },
    { role: "user", content: TEXT_TURN },
  ];
}

function toolInput() {
  return [
    { role: "developer", content: DEVELOPER },
    { role: "user", content: TOOL_TURN },
  ];
}

/** The fields every request carries: the stateless, streaming shape decision 20 fixes. */
function baseBody(model, cap) {
  return { model, store: false, stream: true, max_output_tokens: cap };
}

/**
 * One probe is one question about one field. `build` returns the body, or null when the probe
 * cannot run because a probe it depends on gave it nothing to work with.
 */
const PROBES = [
  {
    id: "base",
    asks: "store false, stream true, a developer message, max_output_tokens",
    build: (model) => ({ ...baseBody(model, TEXT_CAP), input: textInput() }),
  },
  {
    id: "temperature",
    asks: "temperature 0.7",
    build: (model) => ({ ...baseBody(model, TEXT_CAP), input: textInput(), temperature: 0.7 }),
  },
  {
    id: "top_p",
    asks: "top_p 0.9",
    build: (model) => ({ ...baseBody(model, TEXT_CAP), input: textInput(), top_p: 0.9 }),
  },
  ...EFFORTS.map((effort) => ({
    id: `effort:${effort}`,
    asks: `reasoning.effort ${effort}`,
    build: (model) => ({ ...baseBody(model, TEXT_CAP), input: textInput(), reasoning: { effort } }),
  })),
  {
    id: "summary",
    asks: "reasoning.summary auto at effort low, on a turn worth thinking about",
    build: (model) => ({
      ...baseBody(model, TOOL_CAP),
      input: [
        { role: "developer", content: DEVELOPER },
        { role: "user", content: THINKING_TURN },
      ],
      reasoning: { effort: "low", summary: "auto" },
    }),
  },
  {
    id: "cache_key",
    asks: "prompt_cache_key",
    build: (model) => ({
      ...baseBody(model, TEXT_CAP),
      input: textInput(),
      prompt_cache_key: "lmsa-probe",
    }),
  },
  {
    id: "tools:plain",
    asks: "a top-level function tool with parallel_tool_calls false",
    build: (model) => ({
      ...baseBody(model, TOOL_CAP),
      input: toolInput(),
      tools: [READ_NOTE],
      parallel_tool_calls: false,
    }),
  },
  {
    id: "tools:namespace",
    asks: "the same tool inside a namespace (decision 23)",
    build: (model) => ({
      ...baseBody(model, TOOL_CAP),
      input: toolInput(),
      tools: [VAULT_NAMESPACE],
      parallel_tool_calls: false,
    }),
  },
  {
    id: "replay",
    asks: "the namespaced call's output items sent back with the tool result",
    build: (model, earlier) => replayBody(model, earlier["tools:namespace"], {}),
  },
  {
    id: "tools:reasoning",
    asks: "the namespaced tool at effort low, so newer models (default effort none) reason first",
    build: (model) => ({
      ...baseBody(model, TOOL_CAP),
      input: toolInput(),
      tools: [VAULT_NAMESPACE],
      parallel_tool_calls: false,
      reasoning: { effort: "low" },
    }),
  },
  {
    id: "replay:reasoning",
    asks: "that call replayed with its encrypted reasoning item (decision 22)",
    build: (model, earlier) =>
      replayBody(model, earlier["tools:reasoning"], { reasoning: { effort: "low" } }),
  },
];

/**
 * The turn after a tool call: the original input, every output item the call produced (reasoning
 * included, exactly as returned), and the tool's result. Null when the call produced no call.
 */
function replayBody(model, source, extra) {
  const output = source?.output;
  const call = output?.find((item) => item.type === "function_call");
  if (!call) return null;
  return {
    ...baseBody(model, TOOL_CAP),
    input: [
      ...toolInput(),
      ...output,
      { type: "function_call_output", call_id: call.call_id, output: NOTE_RESULT },
    ],
    tools: [VAULT_NAMESPACE],
    parallel_tool_calls: false,
    ...extra,
  };
}

// ─── the Chat Completions suite ─────────────────────────────────────────────────────────────

/** The shipped provider sends the system prompt as a `system` message and tools in this shape. */
function chatMessages(turn) {
  return [
    { role: "system", content: DEVELOPER },
    { role: "user", content: turn },
  ];
}

const CHAT_READ_NOTE = {
  type: "function",
  function: {
    name: READ_NOTE.name,
    description: READ_NOTE.description,
    parameters: READ_NOTE.parameters,
  },
};

/** The profile default the shipped body always carries. */
const SHIPPED_TEMPERATURE = 0.7;

/**
 * The shipped body's fixed part: `temperature` always, `stream_options` for usage. The output cap
 * is `max_completion_tokens` as a cost guard, except in the probe that asks about `max_tokens`.
 */
function shippedChat(model, turn, cap) {
  return {
    model,
    messages: chatMessages(turn),
    temperature: SHIPPED_TEMPERATURE,
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: cap,
  };
}

function fixedChat(model, turn, cap) {
  return {
    model,
    messages: chatMessages(turn),
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: cap,
  };
}

const CHAT_PROBES = [
  {
    id: "shipped",
    asks: "the shipped body with defaults: temperature 0.7, stream_options",
    build: (model) => shippedChat(model, TEXT_TURN, TEXT_CAP),
  },
  {
    id: "shipped:reasoning",
    asks: "the shipped body with the reasoning selector set: top-level reasoning medium",
    build: (model) => ({ ...shippedChat(model, TEXT_TURN, TEXT_CAP), reasoning: "medium" }),
  },
  {
    id: "shipped:max_tokens",
    asks: "the shipped body with a maximum set: max_tokens in place of max_completion_tokens",
    build: (model) => {
      const { max_completion_tokens: _cap, ...body } = shippedChat(model, TEXT_TURN, TEXT_CAP);
      return { ...body, max_tokens: TEXT_CAP };
    },
  },
  {
    id: "shipped:tools",
    asks: "the shipped body with tools and parallel_tool_calls false",
    build: (model) => ({
      ...shippedChat(model, TOOL_TURN, TOOL_CAP),
      tools: [CHAT_READ_NOTE],
      parallel_tool_calls: false,
    }),
  },
  {
    id: "fixed",
    asks: "no temperature, max_completion_tokens",
    build: (model) => fixedChat(model, TEXT_TURN, TEXT_CAP),
  },
  // The shipped probes answer "does what users send work"; a model that rejects `temperature`
  // reports only that, so these two ask about the other two suspects with temperature out of the way.
  {
    id: "only:reasoning",
    asks: "the fixed body plus top-level reasoning medium, alone",
    build: (model) => ({ ...fixedChat(model, TEXT_TURN, TEXT_CAP), reasoning: "medium" }),
  },
  {
    id: "only:max_tokens",
    asks: "the fixed body with max_tokens in place of max_completion_tokens, alone",
    build: (model) => {
      const { max_completion_tokens: _cap, ...body } = fixedChat(model, TEXT_TURN, TEXT_CAP);
      return { ...body, max_tokens: TEXT_CAP };
    },
  },
  {
    id: "fixed:effort",
    asks: "the fixed body with reasoning_effort low",
    build: (model) => ({ ...fixedChat(model, TEXT_TURN, TEXT_CAP), reasoning_effort: "low" }),
  },
  {
    id: "fixed:tools",
    asks: "the fixed body with tools and parallel_tool_calls false",
    build: (model) => ({
      ...fixedChat(model, TOOL_TURN, TOOL_CAP),
      tools: [CHAT_READ_NOTE],
      parallel_tool_calls: false,
    }),
  },
];

/**
 * Chat Completions, effort sweep: whether each model's Responses effort set holds on this API, and
 * whether the models that accept sampling keep accepting it once an effort is set (the payload fix
 * plan, Stage 0). A separate suite so the nine probes above are not re-sent.
 */
const CHAT_EFFORT_PROBES = [
  ...EFFORTS.map((effort) => ({
    id: `effort:${effort}`,
    asks: `the fixed body with reasoning_effort ${effort}`,
    build: (model) => ({ ...fixedChat(model, TEXT_TURN, TEXT_CAP), reasoning_effort: effort }),
  })),
  {
    id: "temperature+effort",
    asks: "the fixed body with temperature 0.7 and reasoning_effort low",
    build: (model) => ({
      ...fixedChat(model, TEXT_TURN, TEXT_CAP),
      temperature: SHIPPED_TEMPERATURE,
      reasoning_effort: "low",
    }),
  },
];

// ─── the network ────────────────────────────────────────────────────────────────────────────

/** The account's model list as OpenAI returns it, `{ data: [{ id, object, created, owned_by }] }`. */
async function listAccountEntries(key) {
  const res = await fetch(`${API}/models`, { headers: { Authorization: `Bearer ${key}` } });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const message = redact(body?.error?.message) ?? `HTTP ${res.status}`;
    throw new Error(`Listing models failed: ${message}`);
  }
  return Array.isArray(body?.data) ? body.data : [];
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends one streaming request and reads the stream to its end.
 *
 * What is kept is what the client needs to know, not the model's prose: the HTTP status, the error
 * the API returned, the order of event types, how the response ended, the output item types, and
 * whether reasoning came back encrypted. The final output items are kept in memory for the replay
 * probe and written only as their types.
 */
async function send(key, suite, body) {
  for (let attempt = 0; ; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${API}${suite.path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const requestId = res.headers.get("x-request-id");
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        const error = errorOf(payload?.error);
        // Chat Completions refuses for credit with a 429 before streaming; that is an answer, not
        // a rate limit to wait out.
        if (isQuota(payload?.error)) return { outcome: "validated", http: res.status, error };
        if (res.status === 429 && attempt < RATE_LIMIT_RETRIES) {
          const after = Number(res.headers.get("retry-after"));
          await wait(Number.isFinite(after) && after > 0 ? after * 1000 : 5000 * (attempt + 1));
          continue;
        }
        return { outcome: "rejected", http: res.status, requestId, error };
      }
      return { http: res.status, requestId, ...(await suite.read(res.body)) };
    } catch (error) {
      const reason = controller.signal.aborted ? "timed out" : String(error?.message ?? error);
      return { outcome: "failed", error: { message: reason } };
    } finally {
      clearTimeout(timer);
    }
  }
}

function errorOf(error) {
  if (!error) return { message: "no error body" };
  return { type: error.type, code: error.code, param: error.param, message: redact(error.message) };
}

/** An auth error can quote part of the key back; nothing key-shaped reaches the screen or disk. */
function redact(text) {
  return typeof text === "string" ? text.replace(/sk-[\w*-]+/g, "sk-[redacted]") : text;
}

/** Calls `onEvent` with each server-sent event's parsed `data` payload, to the end of the stream. */
async function eachEvent(stream, onEvent) {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffer = "";
  const take = (block) => {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") return;
    try {
      onEvent(JSON.parse(data));
    } catch {
      // A payload that is not JSON carries nothing this record keeps.
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let split;
    while ((split = buffer.indexOf("\n\n")) >= 0) {
      take(buffer.slice(0, split));
      buffer = buffer.slice(split + 2);
    }
  }
  if (buffer.trim()) take(buffer);
}

async function readStream(stream) {
  const events = [];
  let final = null;
  let streamError = null;
  await eachEvent(stream, (event) => {
    if (events[events.length - 1] !== event.type) events.push(event.type);
    if (event.response && /^response\.(completed|incomplete|failed)$/.test(event.type)) {
      final = event.response;
    }
    if (event.type === "error") streamError = errorOf(event.error ?? event);
  });

  const output = final?.output ?? [];
  const status = final?.status ?? null;
  let outcome = "failed";
  if (status === "completed") outcome = "completed";
  else if (status === "incomplete") outcome = "incomplete";
  else if (isQuota(streamError ?? final?.error)) outcome = "validated";
  else if (streamError || final?.error) outcome = "stream-error";
  return {
    outcome,
    status,
    incompleteReason: final?.incomplete_details?.reason ?? null,
    error: streamError ?? (final?.error ? errorOf(final.error) : undefined),
    events,
    outputTypes: output.map((item) => item.type),
    encryptedReasoning: output.some((item) => item.type === "reasoning" && item.encrypted_content),
    reasoningSummary: output.some((item) => item.type === "reasoning" && item.summary?.length > 0),
    toolCall: describeCall(output.find((item) => item.type === "function_call")),
    usage: final?.usage ?? null,
    output,
  };
}

/** The Chat Completions stream: chunks of `choices[0].delta`, a finish reason, a usage chunk. */
async function readChatStream(stream) {
  let finishReason = null;
  let streamError = null;
  let usage = null;
  let text = 0;
  const call = { name: null, arguments: "" };
  await eachEvent(stream, (chunk) => {
    if (chunk.error) streamError = errorOf(chunk.error);
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    if (typeof choice.delta?.content === "string") text += choice.delta.content.length;
    for (const piece of choice.delta?.tool_calls ?? []) {
      if (piece.function?.name) call.name = piece.function.name;
      if (piece.function?.arguments) call.arguments += piece.function.arguments;
    }
  });
  let outcome = "failed";
  if (finishReason === "length") outcome = "incomplete";
  else if (finishReason) outcome = "completed";
  else if (isQuota(streamError)) outcome = "validated";
  else if (streamError) outcome = "stream-error";
  return {
    outcome,
    finishReason,
    error: streamError ?? undefined,
    textChars: text,
    toolCall: call.name ? { name: call.name, arguments: call.arguments } : null,
    usage,
  };
}


// ─── the capture suite (Responses client plan, Stage 0) ─────────────────────────────────────

/** Invented notes the tool returns, by title. */
const NOTES = {
  "harbour lights": NOTE_RESULT,
  "tide tables": "Tide Tables: the harbourmaster's daughter counts ships by lantern light each night.",
};

const CAPTURE_TOOL_TURN =
  "Read the note titled Harbour Lights, then tell me in one sentence what the keeper is waiting for.";
const HARD_TOOL_TURN =
  "Read the notes titled Harbour Lights and Tide Tables, one at a time, then say in two sentences " +
  "which should open the story and why.";
const FOLLOW_UP_TURN = "Now suggest a chapter title in five words or fewer.";
const IMAGE_TOOL_TURN =
  "Read the note titled Harbour Lights. It contains a picture: tell me its main colour in one word.";

/** 1 by 1 red pixel, invented content for the image-in-a-tool-result probe. */
const RED_PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const CAPTURE_CAP = 2048;
const SIZE_CAP = 4096;
const TINY_CAP = 16;

/** Each catalog model's effort list, so a probe asks only for an effort the model takes. */
function catalogEfforts() {
  const catalog = JSON.parse(readFileSync(join(ROOT, "src/providers/catalogData.json"), "utf8"));
  return new Map(
    catalog.providers.openai.map((entry) => [entry.modelId, entry.reasoningEfforts ?? []])
  );
}
const EFFORTS_BY_MODEL = catalogEfforts();

/** `{ reasoning: { effort } }` with the first of `wanted` the model lists, or nothing. */
function effortFor(model, ...wanted) {
  const listed = EFFORTS_BY_MODEL.get(model) ?? [];
  const effort = wanted.find((value) => listed.includes(value));
  return effort ? { reasoning: { effort } } : {};
}

function userTurn(text) {
  return { role: "user", content: text };
}

/** The tool's answer to a call: the invented note named by its `title` argument. */
function noteFor(call) {
  let title = "";
  try {
    title = String(JSON.parse(call.arguments).title ?? "").toLowerCase();
  } catch {
    // Malformed arguments get the not-found answer, as the plugin's tools would give.
  }
  return NOTES[title] ?? `No note titled "${title}".`;
}

function toolBody(model, input, cap, extra = {}) {
  return {
    ...baseBody(model, cap),
    input,
    tools: [VAULT_NAMESPACE],
    parallel_tool_calls: false,
    ...extra,
  };
}

/**
 * The next request after `source`: everything it was sent, every output item it returned in its
 * original order, and an answer to each call it made. Null when it made no call, so a chain ends
 * where the model stopped calling tools.
 */
function continueAfterCalls(model, source, cap, extra, output = (call) => noteFor(call)) {
  const calls = (source?.output ?? []).filter((item) => item.type === "function_call");
  if (!source?.sentInput || calls.length === 0) return null;
  return toolBody(
    model,
    [
      ...source.sentInput,
      ...source.output,
      ...calls.map((call) => ({ type: "function_call_output", call_id: call.call_id, output: output(call) })),
    ],
    cap,
    extra
  );
}

/** The second turn of a conversation whose first turn is `call` then `answer`. */
function secondTurn(model, call, answer, extra) {
  if (!call?.sentInput || !answer?.sentInput || !answer.output) return null;
  return {
    ...baseBody(model, CAPTURE_CAP),
    input: [...answer.sentInput, ...answer.output, userTurn(FOLLOW_UP_TURN)],
    tools: [VAULT_NAMESPACE],
    parallel_tool_calls: false,
    ...extra,
  };
}

const CAPTURE_PROBES = [
  {
    id: "text",
    asks: "S1: a plain text reply, raw events kept",
    build: (model) => ({ ...baseBody(model, CAPTURE_CAP), input: textInput() }),
  },
  {
    id: "tool",
    asks: "S1: a namespaced tool call at effort medium where listed",
    build: (model) =>
      toolBody(
        model,
        [{ role: "developer", content: DEVELOPER }, userTurn(CAPTURE_TOOL_TURN)],
        CAPTURE_CAP,
        effortFor(model, "medium")
      ),
  },
  {
    id: "tool:answer",
    asks: "S1: that call's output items and the tool result sent back; the turn's answer",
    build: (model, earlier) =>
      continueAfterCalls(model, earlier.tool, CAPTURE_CAP, effortFor(model, "medium")),
  },
  {
    id: "cap",
    asks: "S1: a reply cut off by a tiny output cap",
    build: (model) => ({
      ...baseBody(model, TINY_CAP),
      input: [{ role: "developer", content: DEVELOPER }, userTurn(THINKING_TURN)],
      ...effortFor(model, "low"),
    }),
  },
  {
    id: "turn2",
    asks: "S3: a second turn carrying the first turn's items, reasoning included, same model",
    build: (model, earlier) =>
      secondTurn(model, earlier.tool, earlier["tool:answer"], effortFor(model, "medium")),
  },
  {
    id: "turn2:other",
    asks: "S3: the same second turn sent to a different model (the next one chosen)",
    build: (model, earlier, context) =>
      context.partner
        ? secondTurn(
            context.partner,
            earlier.tool,
            earlier["tool:answer"],
            effortFor(context.partner, "medium")
          )
        : null,
  },
  {
    id: "size:1",
    asks: "S2: two notes to read at effort high, first round",
    build: (model) =>
      toolBody(
        model,
        [{ role: "developer", content: DEVELOPER }, userTurn(HARD_TOOL_TURN)],
        SIZE_CAP,
        effortFor(model, "high")
      ),
  },
  {
    id: "size:2",
    asks: "S2: second round",
    build: (model, earlier) =>
      continueAfterCalls(model, earlier["size:1"], SIZE_CAP, effortFor(model, "high")),
  },
  {
    id: "size:3",
    asks: "S2: third round, if the model is still calling",
    build: (model, earlier) =>
      continueAfterCalls(model, earlier["size:2"], SIZE_CAP, effortFor(model, "high")),
  },
  {
    id: "temperature+effort",
    asks: "S4: temperature 0.7 with effort low",
    build: (model) => {
      const effort = effortFor(model, "low");
      if (!effort.reasoning) return null;
      return { ...baseBody(model, CAPTURE_CAP), input: textInput(), temperature: 0.7, ...effort };
    },
  },
  {
    id: "image",
    asks: "S6: a tool call whose result will carry an image",
    build: (model) =>
      toolBody(
        model,
        [{ role: "developer", content: DEVELOPER }, userTurn(IMAGE_TOOL_TURN)],
        CAPTURE_CAP,
        effortFor(model, "low")
      ),
  },
  {
    id: "image:answer",
    asks: "S6: the tool result as an array with an input_image part",
    build: (model, earlier) =>
      continueAfterCalls(model, earlier.image, CAPTURE_CAP, effortFor(model, "low"), (call) => [
        { type: "input_text", text: noteFor(call) },
        { type: "input_image", image_url: RED_PIXEL },
      ]),
  },
];

// ─── S7: history rebuilt the way the plugin stores it (Responses client plan) ───────────────

/**
 * The plugin does not keep OpenAI's message or call item ids; it keeps the reasoning items
 * verbatim (the capsule), the prose, each call's id, name and arguments, and the message
 * `phase`. These items are what it can rebuild: no `id`, no `status`.
 */
function rebuildOutput(output) {
  return (output ?? []).map((item) => {
    if (item.type === "reasoning") return item;
    if (item.type === "function_call") {
      return {
        type: "function_call",
        call_id: item.call_id,
        name: item.name,
        ...(item.namespace ? { namespace: item.namespace } : {}),
        arguments: item.arguments,
      };
    }
    if (item.type === "message") {
      return {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: outputText([item]) }],
        ...(item.phase ? { phase: item.phase } : {}),
      };
    }
    return item;
  });
}

function rebuiltContinuation(model, source, extra) {
  const calls = (source?.output ?? []).filter((item) => item.type === "function_call");
  if (!source?.sentInput || calls.length === 0) return null;
  return toolBody(
    model,
    [
      ...source.sentInput,
      ...rebuildOutput(source.output),
      ...calls.map((call) => ({ type: "function_call_output", call_id: call.call_id, output: noteFor(call) })),
    ],
    CAPTURE_CAP,
    extra
  );
}

const REBUILT_PROBES = [
  {
    id: "tool",
    asks: "a namespaced tool call at effort medium where listed (the source turn)",
    build: (model) =>
      toolBody(
        model,
        [{ role: "developer", content: DEVELOPER }, userTurn(CAPTURE_TOOL_TURN)],
        CAPTURE_CAP,
        effortFor(model, "medium")
      ),
  },
  {
    id: "rebuilt:call",
    asks: "S7: reasoning verbatim, then the call rebuilt without id or status, then the result",
    build: (model, earlier) => rebuiltContinuation(model, earlier.tool, effortFor(model, "medium")),
  },
  {
    id: "rebuilt:turn2",
    asks: "S7: a second turn whose first turn is rebuilt (message without id, phase kept)",
    build: (model, earlier) => {
      const answer = earlier["rebuilt:call"];
      if (!answer?.sentInput || !answer.output) return null;
      return {
        ...baseBody(model, CAPTURE_CAP),
        input: [...answer.sentInput, ...rebuildOutput(answer.output), userTurn(FOLLOW_UP_TURN)],
        tools: [VAULT_NAMESPACE],
        parallel_tool_calls: false,
        ...effortFor(model, "medium"),
      };
    },
  },
];

/** Like `readStream`, but keeps every event payload, for fixtures. */
async function readCaptureStream(stream) {
  const raw = [];
  const [forRecord, forRaw] = stream.tee();
  const [record] = await Promise.all([
    readStream(forRecord),
    eachEvent(forRaw, (event) => raw.push(event)),
  ]);
  return { ...record, rawEvents: raw, text: outputText(record.output) };
}

function outputText(output) {
  return (output ?? [])
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text")
    .map((part) => part.text)
    .join("");
}

/** S2: per response, the reasoning items' sizes and where they sit among the output items. */
function reasoningShape(output) {
  const items = output ?? [];
  return {
    order: items.map((item) => item.type),
    reasoningItems: items.filter((item) => item.type === "reasoning").length,
    largestEncrypted: Math.max(
      0,
      ...items
        .filter((item) => item.type === "reasoning")
        .map((item) => String(item.encrypted_content ?? "").length)
    ),
    outputJsonChars: JSON.stringify(items).length,
  };
}

const SUITES = {
  responses: { id: "responses", path: "/responses", probes: PROBES, read: readStream },
  chat: { id: "chat", path: "/chat/completions", probes: CHAT_PROBES, read: readChatStream },
  chatEffort: {
    id: "chat-effort",
    path: "/chat/completions",
    probes: CHAT_EFFORT_PROBES,
    read: readChatStream,
  },
  capture: {
    id: "responses-capture",
    path: "/responses",
    probes: CAPTURE_PROBES,
    read: readCaptureStream,
    keepEverything: true,
    resendOnCredit: true,
    planModels: ["gpt-5.4-mini", "gpt-5.6-terra", "gpt-6.1-terra", "gpt-6-astra", "gpt-4.1-mini"],
  },
  rebuilt: {
    id: "responses-rebuilt",
    path: "/responses",
    probes: REBUILT_PROBES,
    read: readCaptureStream,
    keepEverything: true,
    resendOnCredit: true,
    planModels: [
      "gpt-4.1-mini",
      "gpt-5.4-mini",
      "gpt-5.5",
      "gpt-5.6-terra",
      "gpt-6.1-terra",
      "gpt-6.2-sol",
      "o3",
    ],
  },
};

/**
 * An account with no credits still gets every request validated: the refusal arrives in the stream,
 * after `response.created`, as a failed response. So a quota refusal means the body was accepted,
 * and it is recorded as that rather than as a failure, which would hide the answer the run exists
 * to get. Measured 2026-12-09 on an account with an exhausted balance.
 */
function isQuota(error) {
  return error?.type === "insufficient_quota" || error?.code === "credit_balance_exhausted";
}

function describeCall(call) {
  if (!call) return null;
  return { name: call.name, namespace: call.namespace ?? null, arguments: call.arguments };
}

// ─── running a model ────────────────────────────────────────────────────────────────────────

async function probeModel(key, suite, model, onResult, context = {}) {
  const results = {};
  for (const probe of suite.probes) {
    const body = probe.build(model, results, context);
    const result = body ? await sendOnce(key, suite, body) : { outcome: "skipped" };
    if (body?.model && body.model !== model) result.sentTo = body.model;
    if (body) result.sentInput = body.input;
    results[probe.id] = result;
    onResult(model, probe.id, result);
  }
  return results;
}

/**
 * `send`, plus S5 for the capture suite: a request refused for credit after acceptance is resent
 * once, identically, and both answers are kept. The resend's answer is the one later probes build
 * on, so a refusal does not end a chain.
 */
async function sendOnce(key, suite, body) {
  const first = await send(key, suite, body);
  if (!suite.resendOnCredit || first.outcome !== "validated") return first;
  const second = await send(key, suite, body);
  return { ...second, firstAttempt: { outcome: first.outcome, error: first.error } };
}

async function inPool(items, size, work) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(size, queue.length) }, async () => {
    while (queue.length > 0) await work(queue.shift());
  });
  await Promise.all(workers);
}

// ─── reporting ──────────────────────────────────────────────────────────────────────────────

const CELL = {
  completed: "ok",
  incomplete: "cap",
  validated: "val",
  rejected: "REJ",
  "stream-error": "ERR",
  failed: "ERR",
  skipped: "-",
};

function matrix(models, results, probes) {
  const ids = probes.map((probe) => probe.id);
  const nameWidth = Math.max(5, ...models.map((model) => model.length));
  const widths = ids.map((id) => Math.max(id.length, 3));
  const row = (name, cells) =>
    `${name.padEnd(nameWidth)}  ${cells.map((cell, i) => cell.padEnd(widths[i])).join("  ")}`;
  const lines = [row("model", ids)];
  for (const model of models) {
    lines.push(row(model, ids.map((id) => CELL[results[model]?.[id]?.outcome] ?? "?")));
  }
  return lines.join("\n");
}

/** Groups non-acceptances by probe and message, so twenty identical rejections read as one line. */
function rejections(results) {
  const groups = new Map();
  for (const [model, probes] of Object.entries(results)) {
    for (const [id, result] of Object.entries(probes)) {
      if (!["rejected", "stream-error", "failed"].includes(result.outcome)) continue;
      const error = result.error ?? {};
      const key = `${id}  ${result.http ?? ""} ${error.code ?? ""} ${error.param ?? ""}: ${
        error.message ?? ""
      }`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(model);
    }
  }
  return [...groups.entries()].map(([key, models]) => `${key}\n    ${models.join(", ")}`);
}

/**
 * The record on disk: everything except the output items and the sent input, unless the suite
 * keeps everything (the capture suite, whose output items are its fixtures). Request ids are
 * never written.
 */
function forDisk(results, suite) {
  const out = {};
  for (const [model, probes] of Object.entries(results)) {
    out[model] = {};
    for (const [id, result] of Object.entries(probes)) {
      const { output, sentInput, requestId: _requestId, ...kept } = result;
      out[model][id] = suite.keepEverything
        ? { ...kept, sentInput, output, reasoning: output ? reasoningShape(output) : null }
        : kept;
    }
  }
  return out;
}

/** The capture suite's answers to S2 to S6, one line each per model. */
function captureSummary(models, results) {
  const lines = [];
  for (const model of models) {
    const r = results[model] ?? {};
    const shapes = ["tool", "tool:answer", "turn2", "size:1", "size:2", "size:3"]
      .map((id) => r[id]?.output && reasoningShape(r[id].output))
      .filter(Boolean);
    const largest = Math.max(0, ...shapes.map((shape) => shape.largestEncrypted));
    const most = Math.max(0, ...shapes.map((shape) => shape.reasoningItems));
    const orders = [...new Set(shapes.map((shape) => shape.order.join(">")))];
    const resent = Object.values(r).filter((result) => result.firstAttempt);
    lines.push(
      `  ${model}\n` +
        `    S2 largest encrypted_content ${largest} chars, at most ${most} reasoning items per response\n` +
        `       output orders: ${orders.join("  |  ") || "none"}\n` +
        `    S3 turn2 ${r.turn2?.outcome ?? "?"}, sent to ${r["turn2:other"]?.sentTo ?? "-"}: ` +
        `${r["turn2:other"]?.outcome ?? "?"}\n` +
        `    S4 temperature+effort ${r["temperature+effort"]?.outcome ?? "?"}\n` +
        `    S5 resends after a credit refusal: ${resent.length}, then ` +
        `${resent.map((result) => result.outcome).join(", ") || "none needed"}\n` +
        `    S6 image in tool result ${r["image:answer"]?.outcome ?? "?"}: "${(r["image:answer"]?.text ?? "").slice(0, 40)}"`
    );
  }
  return lines.join("\n");
}

function totals(results) {
  const sum = { input: 0, output: 0, reasoning: 0, requests: 0 };
  for (const probes of Object.values(results)) {
    for (const result of Object.values(probes)) {
      if (result.outcome !== "skipped") sum.requests += 1;
      const usage = result.usage;
      sum.input += usage?.input_tokens ?? usage?.prompt_tokens ?? 0;
      sum.output += usage?.output_tokens ?? usage?.completion_tokens ?? 0;
      sum.reasoning +=
        usage?.output_tokens_details?.reasoning_tokens ??
        usage?.completion_tokens_details?.reasoning_tokens ??
        0;
    }
  }
  return sum;
}

// ─── the run ────────────────────────────────────────────────────────────────────────────────

function catalogModels() {
  const catalog = JSON.parse(readFileSync(join(ROOT, "src/providers/catalogData.json"), "utf8"));
  return catalog.providers.openai
    .filter((entry) => entry.role === "completion")
    .map((entry) => entry.modelId);
}

function catalogEmbeddingModels() {
  const catalog = JSON.parse(readFileSync(join(ROOT, "src/providers/catalogData.json"), "utf8"));
  return catalog.providers.openai
    .filter((entry) => entry.role === "embedding")
    .map((entry) => entry.modelId);
}

/** Owners OpenAI itself uses. Any other owner names the account's organisation. */
const PUBLIC_OWNERS = new Set(["system", "openai", "openai-internal"]);

/**
 * A fine-tuned model's id and owner carry the account's organisation name
 * (`ft:<base>:<org>::<id>`), so the record keeps only the base model and that it is a fine-tune.
 */
function publicEntry(entry) {
  const id = String(entry?.id ?? "");
  if (id.startsWith("ft:")) {
    return { id: `ft:${id.split(":")[1] ?? "?"}:(organisation removed)`, created: entry.created };
  }
  return {
    id,
    created: entry?.created,
    owned_by: PUBLIC_OWNERS.has(entry?.owned_by) ? entry.owned_by : "(organisation removed)",
  };
}

/**
 * How the release-time catalog sync would treat an id: does it match the provider pattern, and
 * does an exclusion rule drop it. These are the rules Q1 of the discovery plan asks about.
 */
function catalogRuleVerdict(id) {
  if (!PROVIDER_PATTERNS.openai.test(`openai/${id}`)) return "outside the gpt- and o-families";
  const excluded = id.match(EXCLUDED_MODEL_IDS.openai);
  if (excluded) return `excluded by the catalog rules (matches "${excluded[0]}")`;
  return "passes the catalog rules";
}

/**
 * Discovery plan, Stage 0: the account's whole model list against the catalog, with no model
 * request sent. Written to dev/probe/out/ like every record; the maintainer vendors it.
 */
function writeListingRecord(terminal, entries) {
  const account = entries.map(publicEntry).sort((a, b) => a.id.localeCompare(b.id));
  const accountIds = new Set(entries.map((entry) => entry.id));
  const completion = catalogModels();
  const embedding = catalogEmbeddingModels();
  const catalogIds = new Set([...completion, ...embedding]);
  const notInCatalog = account
    .filter((entry) => !catalogIds.has(entry.id))
    .map((entry) => ({ id: entry.id, verdict: catalogRuleVerdict(entry.id) }));
  const record = {
    listedAt: new Date().toISOString(),
    api: `${API}/models`,
    note:
      "Listing only, no model request sent. Fine-tuned ids and non-OpenAI owners are masked " +
      "because they name the account's organisation.",
    counts: {
      account: account.length,
      catalogCompletion: completion.length,
      catalogEmbedding: embedding.length,
      accountNotInCatalog: notInCatalog.length,
    },
    catalogCompletionNotOnAccount: completion.filter((id) => !accountIds.has(id)),
    catalogEmbeddingNotOnAccount: embedding.filter((id) => !accountIds.has(id)),
    accountNotInCatalog: notInCatalog,
    account,
  };
  mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(OUT_DIR, `openai-model-list-${stamp}.json`);
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);

  const passing = notInCatalog.filter((entry) => entry.verdict === "passes the catalog rules");
  terminal.say(
    `\n  ${account.length} models on the account, ${notInCatalog.length} of them not in the catalog.` +
      `\n  Of those, ${passing.length} pass the catalog rules and would show if discovery listed them:` +
      `\n    ${passing.map((entry) => entry.id).join(", ") || "none"}` +
      `\n  Catalog embedding models not on the account: ` +
      `${record.catalogEmbeddingNotOnAccount.join(", ") || "none"}`
  );
  terminal.say(`  Written to ${relative(ROOT, file)}`);
}

const isPro = (model) => /-pro$/.test(model);

async function askModels(terminal, reachable, suite) {
  const standard = reachable.filter((model) => !isPro(model));
  const pro = reachable.filter(isPro);
  const planned = (suite.planModels ?? []).filter((model) => reachable.includes(model));
  const choice = await terminal.choose("Which models", [
    ...(planned.length > 0
      ? [{ label: "The plan's models", detail: planned.join(", "), value: "planned" }]
      : []),
    { label: "Every model except pro", detail: `${standard.length} models`, value: "standard" },
    { label: "Every model", detail: `${reachable.length}, pro models cost the most`, value: "all" },
    { label: "Pro models only", detail: `${pro.length} models`, value: "pro" },
    { label: "One model", detail: "pick from a list", value: "one" },
  ]);
  if (choice === "planned") return planned;
  if (choice === "standard") return standard;
  if (choice === "all") return reachable;
  if (choice === "pro") return pro;
  const one = await terminal.choose(
    "Which model",
    reachable.map((model) => ({ label: model, value: model }))
  );
  return [one];
}

async function main() {
  const terminal = createTerminal();
  try {
    let key = process.env.OPENAI_API_KEY?.trim();
    if (key) terminal.say("  Using OPENAI_API_KEY from the environment.");
    else key = await terminal.line("  OpenAI API key (hidden) > ", { echo: false });
    if (!key) throw new Error("No key given.");

    terminal.status("listing the account's models");
    const entries = await listAccountEntries(key);
    const account = new Set(entries.map((entry) => entry.id));
    terminal.status("");
    const catalog = catalogModels();
    const reachable = catalog.filter((model) => account.has(model));
    const missing = catalog.filter((model) => !account.has(model));
    terminal.say(`  ${reachable.length} of ${catalog.length} catalog models are on this account.`);
    if (missing.length > 0) terminal.say(`  Not on this account: ${missing.join(", ")}`);
    if (reachable.length === 0) throw new Error("No catalog model is reachable with this key.");

    const suite = await terminal.choose("Which API", [
      {
        label: "Model list only",
        detail: "record the account's models against the catalog, no request sent, free",
        value: LISTING_ONLY,
      },
      { label: "Responses API", detail: "the planned shared client (RFC-0019)", value: SUITES.responses },
      { label: "Chat Completions", detail: "what the shipped provider sends, and a fix", value: SUITES.chat },
      {
        label: "Chat Completions, effort sweep",
        detail: "each effort value, and temperature with an effort",
        value: SUITES.chatEffort,
      },
      {
        label: "Responses, capture",
        detail: "raw streams, reasoning replay and sizes (Responses client plan, Stage 0)",
        value: SUITES.capture,
      },
      {
        label: "Responses, rebuilt history",
        detail: "history replayed the way the plugin stores it (Responses client plan, S7)",
        value: SUITES.rebuilt,
      },
    ]);
    if (suite === LISTING_ONLY) {
      writeListingRecord(terminal, entries);
      return;
    }
    const models = await askModels(terminal, reachable, suite);
    const probes = suite.probes;
    const requests = models.length * probes.length;
    terminal.say(
      `\n  ${requests} requests at most, ${probes.length} per model. Each is a short prompt with` +
        ` output capped at ${TEXT_CAP} tokens, ${TOOL_CAP} where a tool or summary is asked for.`
    );
    const go = await terminal.choose("Send them", [
      { label: "Send", value: true },
      { label: "Cancel", value: false },
    ]);
    if (!go) return;

    const results = {};
    let done = 0;
    const onResult = (model, id, result) => {
      done += 1;
      terminal.status(`${done}/${requests}  ${model}  ${id}: ${result.outcome}`);
    };
    await inPool(models, MODELS_IN_FLIGHT, async (model) => {
      const index = models.indexOf(model);
      const partner = models.length > 1 ? models[(index + 1) % models.length] : null;
      results[model] = await probeModel(key, suite, model, onResult, { partner });
    });
    terminal.status("");

    const ordered = models.filter((model) => results[model]);
    const sum = totals(results);
    mkdirSync(OUT_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = join(OUT_DIR, `openai-${suite.id}-${stamp}.json`);
    const record = {
      probedAt: new Date().toISOString(),
      api: `${API}${suite.path}`,
      caps: { text: TEXT_CAP, tools: TOOL_CAP },
      probes: probes.map(({ id, asks }) => ({ id, asks })),
      notOnAccount: missing,
      usage: sum,
      results: forDisk(results, suite),
    };
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);

    terminal.say(`\n${matrix(ordered, results, probes)}\n`);
    terminal.say("  ok: completed   cap: accepted, stopped at the output cap   REJ: rejected");
    terminal.say("  val: accepted, then refused for quota or credit, so nothing ran or was billed");
    terminal.say("  ERR: failed after acceptance or never answered   -: skipped, nothing to replay");
    const grouped = rejections(results);
    if (grouped.length > 0) terminal.say(`\n  Not accepted:\n\n  ${grouped.join("\n\n  ")}`);
    if (suite === SUITES.capture) terminal.say(`\n${captureSummary(ordered, results)}`);
    terminal.say(
      `\n  ${sum.requests} requests, ${sum.input} input tokens, ${sum.output} output tokens` +
        ` (${sum.reasoning} of them reasoning).`
    );
    terminal.say(`  Written to ${relative(ROOT, file)}`);
  } catch (error) {
    if (!isTerminalClosed(error)) {
      terminal.say(`\n  ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  } finally {
    terminal.close();
  }
}

await main();
