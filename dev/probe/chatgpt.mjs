// RFC-0019 gate 2: what the ChatGPT plan route accepts from the plugin, and what OpenAI's
// sign-in docs leave out, measured on a real Plus or Pro account.
//
//   npm run probe:chatgpt
//
// It signs in through the documented flow ("Sign in with ChatGPT" for open-source apps): dynamic
// registration under the plugin's name, PKCE, a loopback listener on 127.0.0.1, then the plan's
// Responses API. From a menu it then:
//
// - lists the account's models (`GET /v1/models` with the plan token);
// - sends the plugin's own request body to chosen models, one field added per probe, so a refusal
//   points at a field: the developer message, `reasoning.effort`, the namespaced tool superset,
//   `prompt_cache_key`, an image, all of them together, the tool round replayed with its
//   encrypted reasoning, and the same request again to see the prompt cache;
// - refreshes the tokens, recording `earliest_refresh_at` against `expires_in`;
// - checks what a request and a refresh get after the user disconnects the app in ChatGPT
//   Settings, and whether signing in again reuses the issued client id;
// - signs out by revoking the refresh token.
//
// The bodies are built by the plugin's own code (the tool superset, the guidance builders,
// `buildResponsesInput`, `buildResponsesPayload`), bundled with esbuild when the probe starts, so
// what is measured is what the client sends.
//
// Tokens are held in memory for the run and never written or printed. The record keeps field
// names, lifetimes, scopes, statuses and error codes, never a token, the ID token, the email or
// the account id. Between runs only the registration is kept, in dev/probe/out/ (ignored by git):
// the host id and the issued client id, neither of them a credential. Each request spends plan
// usage, not API credit; the plan route accepts no output cap, so the prompts ask for one line.

import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, webcrypto } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createTerminal, isTerminalClosed } from "../driver/lib/picker.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const OUT_DIR = join(HERE, "out");
const REGISTRATION_FILE = join(OUT_DIR, "chatgpt-registration.json");

const ISSUER = "https://auth.openai.com";
const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
const API = "https://api.openai.com/v1";
const RESOURCE = API;

/** The plugin's name, as decision 24 registers it. */
const AGENT_NAME = "Writing Assistant Chat";
const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
/** The first registration must use this port; later sign-ins may use any. */
const FIRST_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 180_000;

/** Refresh errors the docs call terminal: the tokens are cleared, the registration kept. */
const TERMINAL_REFRESH = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

// Invented content, no vault text.
const TEXT_TURN = "Reply with the single word: ready.";
const TOOL_TURN =
  "Read the note titled Harbour Lights, then tell me in one sentence what the keeper is waiting for.";
const IMAGE_TURN = "What is the main colour of this picture? One word.";
const NOTE_RESULT = "Harbour Lights: a lighthouse keeper waits for a ship that never arrives.";
/** 1 by 1 red pixel, base64 without the data-URI prefix, as the plugin stores attachments. */
const RED_PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// ─── the plugin's request builders ──────────────────────────────────────────────────────────

/**
 * The plugin's code that builds a Responses body, bundled for Node. The developer message is
 * the default system prompt plus the tool guidance the plugin writes for the full superset; the
 * tools are the superset the cloud providers send, in the one `vault` namespace.
 */
const KIT_SOURCE = `
import { cloudStableToolSet } from "./src/tools/toolSurface";
import { formatResponsesTools } from "./src/tools/formatters/responses";
import { buildResponsesInput } from "./src/api/buildResponsesInput";
import { buildResponsesPayload } from "./src/api/buildResponsesPayload";
import { DEFAULT_SYSTEM_PROMPT, DEFAULT_SETTINGS } from "./src/constants";
import { VAULT_TOOL_NAMES } from "./src/tools/vault/definition";
import { EDIT_TOOL_NAMES } from "./src/tools/editing/definition";
import { VAULT_OPS_TOOL_NAMES } from "./src/tools/vault-ops/definition";
import { buildVaultToolSystemPrompt } from "./src/tools/vault/systemPrompt";
import { buildEditToolSystemPrompt } from "./src/tools/editing/systemPrompt";
import { buildVaultOpToolSystemPrompt } from "./src/tools/vault-ops/systemPrompt";

const superset = cloudStableToolSet({
  memoriesEnabled: DEFAULT_SETTINGS.memoriesEnabled,
  askMaxQuestions: DEFAULT_SETTINGS.askMaxQuestions,
});
const pick = (names: Set<string>) => superset.filter((tool) => names.has(tool.name));

export const developer = [
  DEFAULT_SYSTEM_PROMPT,
  buildVaultToolSystemPrompt(pick(VAULT_TOOL_NAMES)),
  buildEditToolSystemPrompt(pick(EDIT_TOOL_NAMES)),
  buildVaultOpToolSystemPrompt(pick(VAULT_OPS_TOOL_NAMES)),
].join(String.fromCharCode(10, 10));

export const toolNames = superset.map((tool) => tool.name);

/** No maximum and no sampling fields: the plan route refuses both (preview limitations). */
const PARAMS = {
  temperature: 1, maxTokens: null, topP: null, topK: null, minP: null, repeatPenalty: null,
  reasoning: null,
};

export function body(
  model: string,
  messages: unknown[],
  options: { developer: boolean; tools: boolean; cacheKey?: string },
): Record<string, unknown> {
  const request = {
    systemPrompt: options.developer ? developer : "",
    documentContext: null,
    ragContext: null,
    messages,
    ...(options.tools ? { tools: superset } : {}),
  };
  const input = buildResponsesInput(request as never).filter(
    (item) => !(item.role === "developer" && !item.content),
  );
  return JSON.parse(
    buildResponsesPayload(model, input, PARAMS as never, null, {
      tools: options.tools ? formatResponsesTools(superset) : undefined,
      promptCacheKey: options.cacheKey,
    }),
  );
}
`;

async function loadKit() {
  const out = await build({
    stdin: { contents: KIT_SOURCE, resolveDir: ROOT, loader: "ts", sourcefile: "chatgpt-kit.ts" },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "error",
  });
  const code = Buffer.from(out.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${code}`);
}

// ─── the probes ─────────────────────────────────────────────────────────────────────────────

function user(text, image = false) {
  return {
    role: "user",
    content: text,
    ...(image
      ? { attachments: [{ type: "image", id: "pixel", mimeType: "image/png", data: RED_PIXEL }] }
      : {}),
  };
}

/** Each catalog model's effort list; a model the catalog lacks is asked for `medium`. */
function catalogEfforts() {
  const catalog = JSON.parse(readFileSync(join(ROOT, "src/providers/catalogData.json"), "utf8"));
  return new Map(
    catalog.providers.openai
      .filter((entry) => entry.role === "completion")
      .map((entry) => [entry.modelId, entry.reasoningEfforts ?? []])
  );
}
const EFFORTS_BY_MODEL = catalogEfforts();

function effortFor(model) {
  const listed = EFFORTS_BY_MODEL.get(model);
  if (!listed) return "medium";
  if (listed.length === 0) return null;
  return listed.includes("medium") ? "medium" : listed[Math.floor(listed.length / 2)];
}

/**
 * One probe is one question about the plan route. `build` returns the body, or null when the
 * probe has nothing to work with (no effort for a model that takes none, no call to answer).
 */
const PROBES = [
  {
    id: "plain",
    asks: "the docs' own example: one user message, store false, stream true",
    build: (kit, model) => ({ model, store: false, stream: true, input: [user(TEXT_TURN)] }),
  },
  {
    id: "developer",
    asks: "the plugin's system prompt as a leading developer message",
    build: (kit, model) => kit.body(model, [user(TEXT_TURN)], { developer: true, tools: false }),
  },
  {
    id: "effort",
    asks: "reasoning.effort, which the docs neither confirm nor forbid on this route",
    build: (kit, model) => {
      const effort = effortFor(model);
      if (!effort) return null;
      return { model, store: false, stream: true, input: [user(TEXT_TURN)], reasoning: { effort } };
    },
  },
  {
    id: "tools",
    asks: "the plugin's namespaced tool superset with parallel_tool_calls false",
    build: (kit, model) => kit.body(model, [user(TOOL_TURN)], { developer: true, tools: true }),
  },
  {
    id: "cache-key",
    asks: "prompt_cache_key",
    build: (kit, model) =>
      kit.body(model, [user(TEXT_TURN)], { developer: false, tools: false, cacheKey: "probe-1" }),
  },
  {
    id: "image",
    asks: "an image attached to a user message",
    build: (kit, model) => kit.body(model, [user(IMAGE_TURN, true)], { developer: false, tools: false }),
  },
  {
    id: "full",
    asks: "all of it together, the body an agent turn sends: the gate's question",
    build: (kit, model) => fullBody(kit, model),
  },
  {
    id: "full:answer",
    asks: "the tool round's output replayed as returned (encrypted reasoning, ids), then the result",
    build: (kit, model, results) => {
      const source = results.full;
      const calls = (source?.output ?? []).filter((item) => item.type === "function_call");
      if (!source?.sentBody || calls.length === 0) return null;
      return {
        ...source.sentBody,
        input: [
          ...source.sentBody.input,
          ...source.output,
          ...calls.map((call) => ({
            type: "function_call_output",
            call_id: call.call_id,
            output: NOTE_RESULT,
          })),
        ],
      };
    },
  },
  {
    id: "full:again",
    asks: "the same body again: whether the plan route reports cached input",
    build: (kit, model, results) => results.full?.sentBody ?? null,
  },
];

function fullBody(kit, model) {
  const body = kit.body(model, [user(TOOL_TURN)], {
    developer: true,
    tools: true,
    cacheKey: `probe-${model}`,
  });
  const effort = effortFor(model);
  return effort ? { ...body, reasoning: { effort } } : body;
}

// ─── the network ────────────────────────────────────────────────────────────────────────────

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every secret the run holds, so no message quoting one back reaches the screen or the record. */
const secrets = new Set();

function scrub(text) {
  if (typeof text !== "string") return text;
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join("[redacted]");
  return out.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[jwt]");
}

function errorOf(payload) {
  if (!payload) return { message: "no error body" };
  const error = payload.error ?? payload;
  if (typeof error === "string") return { code: error, message: scrub(payload.error_description) };
  return {
    type: error.type,
    code: error.code,
    param: error.param,
    message: scrub(error.message ?? payload.detail),
  };
}

async function postForm(url, fields) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // A non-JSON body is kept only by its length.
  }
  return { status: res.status, json, bodyLength: text.length };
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

/**
 * Sends one streaming Responses request with the plan token and reads it to its end. Kept: the
 * status, the error as the route returned it (a pre-stream refusal may be `{ detail }` rather
 * than an `error` object), the event types in order, how the response ended, the output item
 * types, whether reasoning came back encrypted, the call's name and namespace, and usage. The
 * output items stay in memory for the replay probe.
 */
async function sendResponses(accessToken, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${API}/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { detail: text.slice(0, 300) };
      }
      return { outcome: "rejected", http: res.status, error: errorOf(payload) };
    }
    const events = [];
    let final = null;
    let streamError = null;
    let text = "";
    await eachEvent(res.body, (event) => {
      if (events[events.length - 1] !== event.type) events.push(event.type);
      if (event.type === "response.output_text.delta") text += event.delta ?? "";
      if (event.response && /^response\.(completed|incomplete|failed)$/.test(event.type)) {
        final = event.response;
      }
      if (event.type === "error") streamError = errorOf(event.error ? event : { error: event });
    });
    const output = final?.output ?? [];
    const status = final?.status ?? null;
    let outcome = "failed";
    if (status === "completed") outcome = "completed";
    else if (status === "incomplete") outcome = "incomplete";
    else if (streamError || final?.error) outcome = "stream-error";
    const call = output.find((item) => item.type === "function_call");
    return {
      outcome,
      http: res.status,
      status,
      incompleteReason: final?.incomplete_details?.reason ?? null,
      error: streamError ?? (final?.error ? errorOf({ error: final.error }) : undefined),
      events,
      outputTypes: output.map((item) => item.type),
      encryptedReasoning: output.some((item) => item.type === "reasoning" && item.encrypted_content),
      phases: output.filter((item) => item.phase).map((item) => item.phase),
      toolCall: call ? { name: call.name, namespace: call.namespace ?? null } : null,
      answer: text.slice(0, 80),
      usage: final?.usage ?? null,
      output,
    };
  } catch (error) {
    const reason = controller.signal.aborted ? "timed out" : scrub(String(error?.message ?? error));
    return { outcome: "failed", error: { message: reason } };
  } finally {
    clearTimeout(timer);
  }
}

/** The route's own usage-limit refusal ends a model run; the other probes would get the same. */
function isUsageLimit(result) {
  return /^subscription_sharing_usage_(limit_exceeded|unavailable)$/.test(result.error?.code ?? "");
}

// ─── sign-in ────────────────────────────────────────────────────────────────────────────────

const base64url = (bytes) => Buffer.from(bytes).toString("base64url");
const fromBase64url = (text) => Buffer.from(text, "base64url");

function decodeJwt(token) {
  const [header, payload] = token.split(".");
  return { header: JSON.parse(fromBase64url(header)), claims: JSON.parse(fromBase64url(payload)) };
}

function loadRegistration() {
  if (!existsSync(REGISTRATION_FILE)) return { hostId: `urn:uuid:${randomUUID()}`, clientId: null };
  return JSON.parse(readFileSync(REGISTRATION_FILE, "utf8"));
}

function saveRegistration(registration) {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(REGISTRATION_FILE, `${JSON.stringify(registration, null, 2)}\n`);
}

/** An issued client id identifies the user's registration; the record keeps only its prefix. */
const clientIdShape = (id) => (id ? `${id.slice(0, 7)}... (${id.length} chars)` : null);

function openBrowser(url) {
  const [command, args] =
    process.platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  spawn(command, args, { detached: true, stdio: "ignore" }).unref();
}

/** The loopback listener, started before the browser opens. Resolves with the callback query. */
function listen(port) {
  return new Promise((resolveListen, rejectListen) => {
    let settle;
    const callback = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Sign-in finished. You can close this tab and return to the terminal.");
      settle.resolve(url.searchParams);
    });
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", () => {
      const timer = setTimeout(() => settle.reject(new Error("No callback within 10 minutes.")), SIGN_IN_TIMEOUT_MS);
      const close = () => {
        clearTimeout(timer);
        server.close();
      };
      resolveListen({ port: server.address().port, callback, close });
    });
  });
}

async function discovery() {
  const res = await fetch(DISCOVERY);
  if (!res.ok) throw new Error(`OpenID discovery failed: HTTP ${res.status}`);
  return res.json();
}

/**
 * Decision 26: the ID token checked with WebCrypto alone, no JWT library. Records whether each
 * check passed and which claims exist, never their values.
 */
async function verifyIdToken(idToken, clientId, nonce, config) {
  const [headerPart, payloadPart, signaturePart] = idToken.split(".");
  const { header, claims } = decodeJwt(idToken);
  const jwks = await (await fetch(config.jwks_uri)).json();
  const jwk = jwks.keys?.find((key) => key.kid === header.kid);
  let signatureVerified = false;
  let verifyError = null;
  if (jwk) {
    try {
      const algorithm =
        header.alg === "RS256"
          ? { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
          : header.alg === "ES256"
            ? { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" }
            : null;
      if (!algorithm) throw new Error(`unhandled alg ${header.alg}`);
      const key = await webcrypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
      signatureVerified = await webcrypto.subtle.verify(
        algorithm,
        key,
        fromBase64url(signaturePart),
        new TextEncoder().encode(`${headerPart}.${payloadPart}`)
      );
    } catch (error) {
      verifyError = String(error?.message ?? error);
    }
  }
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  return {
    alg: header.alg,
    keyFound: Boolean(jwk),
    signatureVerified,
    verifyError,
    issuerMatches: claims.iss === config.issuer,
    audienceIsClientId: audience.includes(clientId),
    nonceMatches: claims.nonce === nonce,
    notExpired: typeof claims.exp === "number" && claims.exp * 1000 > Date.now(),
    claimNames: Object.keys(claims).sort(),
  };
}

/** `earliest_refresh_at` as seconds after the token response arrived, whatever its unit. */
function earliestRefreshSeconds(value, receivedAt) {
  if (value === undefined || value === null) return null;
  const ms =
    typeof value === "number"
      ? value > 1e12
        ? value
        : value * 1000
      : Date.parse(String(value));
  return Number.isFinite(ms) ? Math.round((ms - receivedAt) / 1000) : null;
}

/** What a token response says, without a token in it. */
function describeTokens(json, receivedAt, previous) {
  return {
    fields: Object.keys(json).sort(),
    tokenType: json.token_type,
    expiresIn: json.expires_in,
    earliestRefreshAt: {
      raw: json.earliest_refresh_at ?? null,
      type: typeof json.earliest_refresh_at,
      secondsAfterReceipt: earliestRefreshSeconds(json.earliest_refresh_at, receivedAt),
    },
    scope: json.scope,
    planEnabled: String(json.scope ?? "").split(" ").includes(PLAN_SCOPE),
    ...(previous
      ? {
          refreshTokenRotated: Boolean(json.refresh_token) && json.refresh_token !== previous.refresh,
          idTokenReturned: Boolean(json.id_token),
        }
      : {}),
  };
}

function holdTokens(json, receivedAt, previous) {
  const tokens = {
    access: json.access_token,
    refresh: json.refresh_token ?? previous?.refresh,
    idToken: json.id_token ?? previous?.idToken,
    receivedAt,
    expiresIn: json.expires_in,
    earliestRefreshAt: earliestRefreshSeconds(json.earliest_refresh_at, receivedAt),
  };
  secrets.add(tokens.access);
  secrets.add(tokens.refresh);
  secrets.add(tokens.idToken);
  return tokens;
}

async function signIn(terminal, state, { fresh }) {
  const reuse = !fresh && Boolean(state.registration.clientId);
  const step = { step: reuse ? "sign-in, saved client id" : "sign-in, new registration" };
  let listener;
  try {
    listener = await listen(FIRST_PORT);
  } catch (error) {
    if (!reuse) throw new Error(`Port ${FIRST_PORT} is busy; the first registration needs it.`);
    listener = await listen(0);
  }
  step.port = listener.port;
  const redirectUri = `http://127.0.0.1:${listener.port}${CALLBACK_PATH}`;
  const verifier = base64url(randomBytes(32));
  const expectedState = base64url(randomBytes(16));
  const nonce = base64url(randomBytes(16));
  const hint = reuse ? state.tokens?.idToken ?? state.lastIdToken : null;
  const params = new URLSearchParams({
    client_id: reuse ? state.registration.clientId : "dynamic_agent_client",
    ...(reuse ? {} : { agent_name_hint: AGENT_NAME }),
    ext_agent_host_id: state.registration.hostId,
    ...(hint ? { id_token_hint: hint } : {}),
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    state: expectedState,
    nonce,
    code_challenge_method: "S256",
    code_challenge: base64url(createHash("sha256").update(verifier).digest()),
  });
  step.sentIdTokenHint = Boolean(hint);
  const url = `${AUTHORIZE}?${params}`;
  openBrowser(url);
  terminal.say("\n  A browser tab opened for the sign-in. Finish it there; this waits for the callback.");
  // A URL carrying the ID token hint is never printed (SIWC credential security).
  if (!hint) terminal.say(`  If no tab opened, paste this into a browser:\n\n  ${url}\n`);
  terminal.status("waiting for the browser");

  let query;
  try {
    query = await listener.callback;
  } finally {
    listener.close();
    terminal.status("");
  }
  step.callbackParams = [...query.keys()].sort();
  step.stateMatches = query.get("state") === expectedState;
  if (query.get("error")) {
    step.outcome = "refused";
    step.error = { code: query.get("error"), message: scrub(query.get("error_description")) };
    return step;
  }
  if (!step.stateMatches) {
    step.outcome = "failed";
    step.error = { message: "state did not match; the code was not exchanged" };
    return step;
  }
  const returnedClientId = query.get("client_id");
  step.clientIdReturned = Boolean(returnedClientId);
  if (reuse && returnedClientId) step.clientIdMatchesSaved = returnedClientId === state.registration.clientId;
  const clientId = reuse ? state.registration.clientId : returnedClientId;
  if (!clientId) {
    step.outcome = "failed";
    step.error = { message: "a new registration returned no client id" };
    return step;
  }
  if (reuse && returnedClientId && returnedClientId !== clientId) {
    step.outcome = "failed";
    step.error = { message: "the callback named a different client id; rejected per the docs" };
    return step;
  }
  step.clientId = clientIdShape(clientId);
  secrets.add(query.get("code"));

  const exchange = await postForm(TOKEN, {
    grant_type: "authorization_code",
    client_id: clientId,
    code: query.get("code"),
    code_verifier: verifier,
    redirect_uri: redirectUri,
    resource: RESOURCE,
  });
  step.exchangeStatus = exchange.status;
  if (exchange.status !== 200 || !exchange.json?.access_token) {
    step.outcome = "failed";
    step.error = errorOf(exchange.json);
    return step;
  }
  const receivedAt = Date.now();
  const tokens = holdTokens(exchange.json, receivedAt, null);
  step.tokens = describeTokens(exchange.json, receivedAt, null);

  const config = await discovery();
  step.discovery = {
    issuer: config.issuer,
    authorization_endpoint: config.authorization_endpoint,
    token_endpoint: config.token_endpoint,
    revocation_endpoint: config.revocation_endpoint ?? null,
    jwks_uri: config.jwks_uri,
  };
  step.idToken = tokens.idToken
    ? await verifyIdToken(tokens.idToken, clientId, nonce, config)
    : { returned: false };
  const access = decodeJwt(tokens.access).claims;
  step.accessToken = {
    claimNames: Object.keys(access).sort(),
    audience: access.aud,
    issuer: access.iss,
    clientIdMatches: access.client_id === clientId,
    lifetimeSeconds: access.exp - access.iat,
  };

  state.registration = { hostId: state.registration.hostId, clientId };
  saveRegistration(state.registration);
  state.tokens = tokens;
  state.lastIdToken = tokens.idToken;
  step.outcome = step.tokens.planEnabled ? "signed-in" : "signed-in, plan usage not granted";
  return step;
}

// ─── the session's other steps ──────────────────────────────────────────────────────────────

async function refresh(state) {
  const previous = state.tokens;
  const secondsSinceIssue = Math.round((Date.now() - previous.receivedAt) / 1000);
  const step = {
    step: "refresh",
    secondsSinceIssue,
    beforeEarliestRefreshAt:
      previous.earliestRefreshAt === null ? null : secondsSinceIssue < previous.earliestRefreshAt,
  };
  const res = await postForm(TOKEN, {
    grant_type: "refresh_token",
    client_id: state.registration.clientId,
    refresh_token: previous.refresh,
    resource: RESOURCE,
  });
  step.status = res.status;
  if (res.status === 200 && res.json?.access_token) {
    const receivedAt = Date.now();
    step.tokens = describeTokens(res.json, receivedAt, previous);
    state.tokens = holdTokens(res.json, receivedAt, previous);
    step.outcome = "refreshed";
    return step;
  }
  step.error = errorOf(res.json);
  step.outcome = TERMINAL_REFRESH.has(step.error.code) ? "terminal" : "failed";
  if (step.outcome === "terminal") state.tokens = null;
  return step;
}

const DESCRIBED_FIELDS = [
  "context_window",
  "max_context_window",
  "supported_reasoning_levels",
  "default_reasoning_level",
  "input_modalities",
  "supports_parallel_tool_calls",
  "supports_reasoning_summaries",
  "supported_in_api",
  "available_in_plans",
];

async function listModels(state) {
  const res = await fetch(`${API}/models`, {
    headers: { Authorization: `Bearer ${state.tokens.access}` },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { detail: text.slice(0, 300) };
  }
  const step = { step: "models", status: res.status };
  if (!res.ok) {
    step.error = errorOf(json);
    return { step, models: [] };
  }
  const list = json.models ?? json.data ?? [];
  step.topLevelKeys = Object.keys(json).sort();
  step.entryKeys = [...new Set(list.flatMap((model) => Object.keys(model)))].sort();
  // The catalog fields the plugin would otherwise take from its own catalog: whether the plan
  // route describes its models well enough to be their source.
  step.models = list.map((model) => ({
    slug: model.slug ?? model.id,
    displayName: model.display_name ?? null,
    visibility: model.visibility ?? null,
    inCatalog: EFFORTS_BY_MODEL.has(model.slug ?? model.id),
    catalogEfforts: EFFORTS_BY_MODEL.get(model.slug ?? model.id) ?? null,
    described: Object.fromEntries(DESCRIBED_FIELDS.map((field) => [field, model[field] ?? null])),
  }));
  const listed = step.models.filter((model) => model.visibility === "list" || model.visibility === null);
  return { step, models: listed.map((model) => model.slug) };
}

async function probeModels(terminal, state, kit, models) {
  const step = { step: "probes", developerChars: kit.developer.length, tools: kit.toolNames, results: {} };
  const total = models.length * PROBES.length;
  let done = 0;
  outer: for (const model of models) {
    const results = {};
    step.results[model] = results;
    for (const probe of PROBES) {
      const body = probe.build(kit, model, results);
      done += 1;
      if (!body) {
        results[probe.id] = { outcome: "skipped" };
        continue;
      }
      terminal.status(`${done}/${total}  ${model}  ${probe.id}`);
      const result = await sendResponses(state.tokens.access, body);
      results[probe.id] = { ...result, sentBody: body, sent: describeBody(body) };
      if (isUsageLimit(result)) {
        step.stoppedOnUsageLimit = { model, probe: probe.id, code: result.error.code };
        break outer;
      }
      await wait(500);
    }
  }
  terminal.status("");
  return step;
}

/**
 * The first run's identical resend, 500 ms later, read no cache on seven of eight models. This
 * sends the agent body once, then again after each wait, to see whether the cache needs time.
 */
const CACHE_WAITS_MS = [5_000, 30_000, 90_000];

async function cacheCheck(terminal, state, kit, model) {
  const body = fullBody(kit, model);
  const step = { step: "cache check", model, sends: [] };
  for (const waited of [0, ...CACHE_WAITS_MS]) {
    if (waited > 0) {
      terminal.status(`waiting ${waited / 1000} s before the next identical request`);
      await wait(waited);
    }
    terminal.status(`${model}: send ${step.sends.length + 1} of ${CACHE_WAITS_MS.length + 1}`);
    const result = await sendResponses(state.tokens.access, body);
    const details = result.usage?.input_tokens_details ?? {};
    step.sends.push({
      afterWaitMs: waited,
      outcome: result.outcome,
      error: result.error,
      inputTokens: result.usage?.input_tokens ?? null,
      cachedTokens: details.cached_tokens ?? null,
      cacheWriteTokens: details.cache_write_tokens ?? null,
    });
  }
  terminal.status("");
  return step;
}

/** The model a check sends to: the last one probed, or the account's first listed model. */
async function someModel(state) {
  if (state.lastModel) return state.lastModel;
  const listed = await listModels(state);
  state.lastModel = listed.models[0] ?? null;
  return state.lastModel;
}

/** The fields a body carried, so the record says what was asked without the full input. */
function describeBody(body) {
  return {
    fields: Object.keys(body).sort(),
    inputItems: body.input.map((item) => item.type ?? `message:${item.role}`),
    effort: body.reasoning?.effort ?? null,
  };
}

async function checkAfterDisconnect(state) {
  const step = { step: "after disconnect" };
  step.request = strip(
    await sendResponses(state.tokens.access, {
      model: state.lastModel,
      store: false,
      stream: true,
      input: [user(TEXT_TURN)],
    })
  );
  const refreshed = await refresh(state);
  step.refresh = { status: refreshed.status, outcome: refreshed.outcome, error: refreshed.error };
  return step;
}

async function signOut(state) {
  const config = await discovery();
  const step = { step: "sign-out", revocationEndpoint: config.revocation_endpoint ?? null };
  if (!config.revocation_endpoint) {
    step.outcome = "no revocation endpoint in discovery";
    return step;
  }
  const res = await postForm(config.revocation_endpoint, {
    token: state.tokens.refresh,
    token_type_hint: "refresh_token",
    client_id: state.registration.clientId,
  });
  step.status = res.status;
  step.bodyLength = res.bodyLength;
  if (res.status !== 200) step.error = errorOf(res.json);
  // Whether the access token outlives the revoked refresh token.
  step.accessTokenAfter = strip(
    await sendResponses(state.tokens.access, {
      model: state.lastModel,
      store: false,
      stream: true,
      input: [user(TEXT_TURN)],
    })
  );
  state.tokens = null;
  step.outcome = res.status === 200 ? "revoked" : "not confirmed";
  return step;
}

function strip(result) {
  const { output: _output, sentBody: _sentBody, ...kept } = result;
  return kept;
}

// ─── reporting ──────────────────────────────────────────────────────────────────────────────

const CELL = {
  completed: "ok",
  incomplete: "inc",
  rejected: "REJ",
  "stream-error": "ERR",
  failed: "ERR",
  skipped: "-",
};

function matrix(results) {
  const ids = PROBES.map((probe) => probe.id);
  const models = Object.keys(results);
  const nameWidth = Math.max(5, ...models.map((model) => model.length));
  const widths = ids.map((id) => Math.max(id.length, 3));
  const row = (name, cells) =>
    `  ${name.padEnd(nameWidth)}  ${cells.map((cell, i) => cell.padEnd(widths[i])).join("  ")}`;
  const lines = [row("model", ids)];
  for (const model of models) {
    lines.push(row(model, ids.map((id) => CELL[results[model][id]?.outcome] ?? "?")));
  }
  return lines.join("\n");
}

function refusals(results) {
  const lines = [];
  for (const [model, probes] of Object.entries(results)) {
    for (const [id, result] of Object.entries(probes)) {
      if (!["rejected", "stream-error", "failed"].includes(result.outcome)) continue;
      const error = result.error ?? {};
      lines.push(
        `  ${model} ${id}: ${result.http ?? ""} ${error.code ?? ""} ${error.param ?? ""} ${error.message ?? ""}`
      );
    }
  }
  return lines;
}

/** The record keeps no output items and no sent input: only what each body carried. */
function forDisk(step) {
  if (step.step !== "probes") return step;
  const results = {};
  for (const [model, probes] of Object.entries(step.results)) {
    results[model] = {};
    for (const [id, result] of Object.entries(probes)) results[model][id] = strip(result);
  }
  return { ...step, results };
}

function summarize(step) {
  const lines = [`  ${step.step}: ${step.outcome ?? step.status ?? ""}`];
  if (step.error) lines.push(`    error: ${JSON.stringify(step.error)}`);
  if (step.tokens) {
    const t = step.tokens;
    lines.push(
      `    expires_in ${t.expiresIn}, earliest_refresh_at ${JSON.stringify(t.earliestRefreshAt.raw)}` +
        ` (${t.earliestRefreshAt.secondsAfterReceipt ?? "?"} s after receipt)`
    );
    lines.push(`    scope: ${t.scope}`);
    if ("refreshTokenRotated" in t) lines.push(`    refresh token rotated: ${t.refreshTokenRotated}`);
  }
  if (step.idToken) {
    const v = step.idToken;
    lines.push(
      `    ID token ${v.alg}: signature ${v.signatureVerified}, issuer ${v.issuerMatches},` +
        ` audience ${v.audienceIsClientId}, nonce ${v.nonceMatches}${v.verifyError ? `, ${v.verifyError}` : ""}`
    );
  }
  if ("clientIdReturned" in step) {
    lines.push(
      `    callback returned a client id: ${step.clientIdReturned}` +
        ("clientIdMatchesSaved" in step ? `, same as saved: ${step.clientIdMatchesSaved}` : "")
    );
  }
  if (step.step === "models") {
    lines.push(`    ${(step.models ?? []).map((model) => `${model.slug}${model.inCatalog ? "" : "*"}`).join(", ")}`);
    lines.push("    * not in the API-key catalog");
  }
  if (step.step === "cache check") {
    for (const send of step.sends) {
      lines.push(
        `    after ${send.afterWaitMs / 1000} s: ${send.outcome}, input ${send.inputTokens},` +
          ` cached ${send.cachedTokens}, cache writes ${send.cacheWriteTokens}`
      );
    }
  }
  if (step.request) lines.push(`    request: ${step.request.http ?? ""} ${JSON.stringify(step.request.error ?? step.request.outcome)}`);
  if (step.refresh) lines.push(`    refresh: ${step.refresh.status} ${JSON.stringify(step.refresh.error ?? step.refresh.outcome)}`);
  if (step.accessTokenAfter) {
    lines.push(`    access token after revoking: ${step.accessTokenAfter.http ?? ""} ${step.accessTokenAfter.outcome}`);
  }
  return lines.join("\n");
}

// ─── the run ────────────────────────────────────────────────────────────────────────────────

async function chooseModels(terminal, models) {
  const choice = await terminal.choose("Which models", [
    { label: "One model", detail: "pick from the account's list", value: "one" },
    { label: "Every listed model", detail: `${models.length} models, ${PROBES.length} requests each`, value: "all" },
  ]);
  if (choice === "all") return models;
  return [await terminal.choose("Which model", models.map((model) => ({ label: model, value: model })))];
}

function menu(state) {
  const signedIn = Boolean(state.tokens);
  const saved = Boolean(state.registration.clientId);
  return [
    {
      label: signedIn ? "Sign in again" : "Sign in",
      detail: saved ? "with the saved client id" : "registers this host, the first sign-in",
      value: "sign-in",
    },
    ...(saved ? [{ label: "Register anew", detail: "dynamic registration, a new client id", value: "register" }] : []),
    ...(signedIn
      ? [
          { label: "Probe models", detail: "the plugin's body, one field per probe", value: "probe" },
          {
            label: "Cache check",
            detail: "one agent body sent four times, 5, 30 and 90 s apart",
            value: "cache",
          },
          { label: "Refresh the tokens", detail: "records earliest_refresh_at against now", value: "refresh" },
          {
            label: "Check after a disconnect",
            detail: "disconnect the app in ChatGPT Settings first",
            value: "disconnect",
          },
          { label: "Sign out", detail: "revokes the refresh token", value: "sign-out" },
        ]
      : []),
    { label: "Finish", value: "finish" },
  ];
}

async function main() {
  const terminal = createTerminal();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(OUT_DIR, `chatgpt-gate2-${stamp}.json`);
  const record = { probedAt: new Date().toISOString(), probes: PROBES.map(({ id, asks }) => ({ id, asks })), steps: [] };
  const state = { registration: loadRegistration(), tokens: null, lastIdToken: null, lastModel: null };
  const keep = (step) => {
    record.steps.push({ at: new Date().toISOString(), ...forDisk(step) });
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  };
  try {
    terminal.status("bundling the plugin's request builders");
    const kit = await loadKit();
    terminal.status("");
    terminal.say(
      `  The plugin's body: a ${kit.developer.length}-character developer message and ${kit.toolNames.length} tools.`
    );
    terminal.say(
      state.registration.clientId
        ? "  A saved registration exists for this host; signing in reuses its client id."
        : "  No registration yet: the first sign-in registers this host under the plugin's name."
    );
    let models = [];
    for (;;) {
      const action = await terminal.choose("Next", menu(state));
      if (action === "finish") break;
      let step;
      if (action === "sign-in" || action === "register") {
        step = await signIn(terminal, state, { fresh: action === "register" });
      } else if (action === "refresh") {
        step = await refresh(state);
      } else if (action === "probe") {
        const listed = await listModels(state);
        keep(listed.step);
        terminal.say(summarize(listed.step));
        models = listed.models;
        if (models.length === 0) continue;
        const chosen = await chooseModels(terminal, models);
        state.lastModel = chosen[0];
        step = await probeModels(terminal, state, kit, chosen);
        terminal.say(`\n${matrix(step.results)}\n`);
        terminal.say("  ok: completed   inc: incomplete   REJ: refused before the stream   ERR: failed in it   -: skipped");
        const refused = refusals(step.results);
        if (refused.length > 0) terminal.say(`\n  Not accepted:\n${refused.join("\n")}`);
        if (step.stoppedOnUsageLimit) terminal.say(`\n  Stopped at the usage limit: ${JSON.stringify(step.stoppedOnUsageLimit)}`);
        for (const [model, results] of Object.entries(step.results)) {
          const first = results.full?.usage?.input_tokens_details?.cached_tokens ?? 0;
          const again = results["full:again"]?.usage?.input_tokens_details?.cached_tokens;
          terminal.say(
            `  ${model}: call ${JSON.stringify(results.full?.toolCall ?? null)}, reasoning encrypted ` +
              `${results.full?.encryptedReasoning ?? "?"}, cached input ${first} then ${again ?? "?"}`
          );
        }
        keep(step);
        continue;
      } else if (action === "cache") {
        const listed = await listModels(state);
        keep(listed.step);
        terminal.say(summarize(listed.step));
        if (listed.models.length === 0) continue;
        const model = await terminal.choose(
          "Which model",
          listed.models.map((slug) => ({ label: slug, value: slug }))
        );
        state.lastModel = model;
        step = await cacheCheck(terminal, state, kit, model);
      } else if (action === "disconnect") {
        if (!(await someModel(state))) {
          terminal.say("  The account lists no model to send the check to.");
          continue;
        }
        const ready = await terminal.choose(
          "In ChatGPT Settings, disconnect Writing Assistant Chat, then continue",
          [
            { label: "Disconnected, check now", value: true },
            { label: "Back", value: false },
          ]
        );
        if (!ready) continue;
        step = await checkAfterDisconnect(state);
      } else if (action === "sign-out") {
        if (!(await someModel(state))) {
          terminal.say("  The account lists no model to send the check to.");
          continue;
        }
        step = await signOut(state);
      }
      keep(step);
      terminal.say(`\n${summarize(step)}\n`);
    }
    if (record.steps.length > 0) terminal.say(`\n  Written to ${relative(ROOT, file)}`);
  } catch (error) {
    if (!isTerminalClosed(error)) {
      terminal.say(`\n  ${scrub(error instanceof Error ? error.message : String(error))}`);
      process.exitCode = 1;
    }
  } finally {
    terminal.close();
  }
}

await main();
