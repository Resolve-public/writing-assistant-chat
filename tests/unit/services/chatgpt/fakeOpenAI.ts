/**
 * Test doubles for the ChatGPT account: OpenAI's auth endpoints, the loopback
 * listener, the browser and secret storage. Shapes follow the gate 2 records (P2 to
 * P6, P13, P14), not the docs. Every token here is minted in the test; none is real.
 */
import type { CompletionModel } from "../../../../src/shared/types";
import type { SecretWriter } from "../../../../src/providers/credentials";
import type {
  ChatGptAccountDeps,
  ChatGptHttp,
  HttpReply,
} from "../../../../src/services/chatgpt/ChatGptAccount";
import { ChatGptAccount } from "../../../../src/services/chatgpt/ChatGptAccount";
import { bytesToBase64url } from "../../../../src/services/chatgpt/idToken";
import type { LoopbackListener } from "../../../../src/services/chatgpt/loopback";
import { SignInEndedError } from "../../../../src/services/chatgpt/loopback";
import { DISCOVERY_URL, ISSUER, RESOURCE, SCOPES } from "../../../../src/services/chatgpt/oauth";

export const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
export const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
export const REVOKE = `${ISSUER}/api/accounts/oauth/revoke`;
export const JWKS = `${ISSUER}/.well-known/jwks.json`;
export const ISSUED_CLIENT_ID = "oaiapp_0123456789abcdef0123456789ab";
export const SUBJECT = "user-subject-one";
export const MODELS_URL = `${RESOURCE}/models`;

/** Two listed models and one hidden, in the measured `{ models }` shape (P10, P11). */
export const PLAN_MODELS = {
  models: [
    {
      slug: "gpt-6.1-terra",
      display_name: "GPT-6.1 Terra",
      visibility: "list",
      context_window: 272000,
      input_modalities: ["text", "image"],
      supported_reasoning_levels: [
        { effort: "low", description: "Fast" },
        { effort: "max", description: "Deepest" },
        { effort: "ultra", description: "Maximum reasoning with automatic task delegation" },
      ],
    },
    {
      slug: "gpt-6-luna",
      display_name: "GPT-6-Luna",
      visibility: "list",
      context_window: 500000,
      input_modalities: ["text"],
      supported_reasoning_levels: [{ effort: "medium", description: "Balanced" }],
    },
    { slug: "codex-auto-review", display_name: "Codex Auto Review", visibility: "hide" },
  ],
};

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

export interface Signer {
  jwk: JsonWebKey & { kid: string };
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
}

export async function makeSigner(kid = "key-1"): Promise<Signer> {
  const pair = await crypto.subtle.generateKey(
    { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid };
  return {
    jwk,
    async sign(claims, header = {}) {
      const encode = (value: unknown): string =>
        bytesToBase64url(new TextEncoder().encode(JSON.stringify(value)));
      const head = encode({ alg: "RS256", typ: "JWT", kid, ...header });
      const body = encode(claims);
      const signature = await crypto.subtle.sign(
        RS256,
        pair.privateKey,
        new TextEncoder().encode(`${head}.${body}`),
      );
      return `${head}.${body}.${bytesToBase64url(new Uint8Array(signature))}`;
    },
  };
}

// ---------------------------------------------------------------------------
// Secret storage
// ---------------------------------------------------------------------------

export class MemorySecrets implements SecretWriter {
  readonly values = new Map<string, string>();

  getSecret(id: string): string | null {
    return this.values.get(id) ?? null;
  }

  setSecret(id: string, secret: string): void {
    if (!/^[a-z0-9-]+$/.test(id) || id.length > 64) throw new Error(`invalid secret id: ${id}`);
    this.values.set(id, secret);
  }

  listSecrets(): string[] {
    return [...this.values.keys()];
  }

  json(id: string): Record<string, unknown> | null {
    const raw = this.values.get(id);
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  }
}

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

export type TokenHandler = (fields: Record<string, string>) => HttpReply | Promise<HttpReply>;

export interface Harness {
  account: ChatGptAccount;
  secrets: MemorySecrets;
  signer: Signer;
  clock: { now: number };
  linked: { id: string };
  /** Every form POST, in order. */
  posts: Array<{ url: string; fields: Record<string, string> }>;
  /** Ports the account asked to listen on. */
  listenedPorts: number[];
  /** URLs the account opened in the browser. */
  opened: string[];
  /** Ports whose bind fails as taken. */
  busyPorts: Set<number>;
  /** Scopes the next authorization-code exchange grants. */
  grantedScopes: string[];
  /** Claims merged into the next issued ID token. */
  idTokenClaims: Record<string, unknown>;
  /** Replaces the token endpoint for the refresh grant. */
  onRefresh: TokenHandler;
  /** Replaces the revocation endpoint. */
  onRevoke: TokenHandler;
  /** Replaces the JWKS reply. */
  jwks: () => unknown;
  /** Replaces the model list reply. */
  onModels: (headers: Record<string, string> | undefined) => HttpReply;
  /** The persisted model rows. */
  rows: CompletionModel[];
  /** Resolves when the account next opens the browser. */
  browserOpened(): Promise<URL>;
  /** Delivers the browser's callback to the open listener. */
  deliver(params: Record<string, string>): void;
  /** Makes the open listener time out. */
  timeOut(): void;
  /** Whether the last listener was closed. */
  listenerClosed(): boolean;
  /** Signs in end to end, answering the callback as OpenAI does on a new registration. */
  signInNew(): Promise<Awaited<ReturnType<ChatGptAccount["signIn"]>>>;
}

const DISCOVERY = {
  issuer: ISSUER,
  authorization_endpoint: AUTHORIZE,
  token_endpoint: TOKEN,
  revocation_endpoint: REVOKE,
  jwks_uri: JWKS,
};

export async function makeHarness(signer?: Signer): Promise<Harness> {
  const secrets = new MemorySecrets();
  const key = signer ?? (await makeSigner());
  const clock = { now: Date.UTC(2026, 11, 10, 12, 0, 0) };
  const linked = { id: "" };
  let lastAuthorize: URL | null = null;
  let issued = 0;
  let browserWaiter: ((url: URL) => void) | null = null;
  let pending: {
    resolve: (query: URLSearchParams) => void;
    reject: (error: Error) => void;
    closed: boolean;
  } | null = null;

  const issueTokens = async (clientId: string, nonce: string | null): Promise<HttpReply> => {
    issued += 1;
    const seconds = Math.floor(clock.now / 1000);
    const idToken = await key.sign({
      iss: ISSUER,
      aud: [clientId],
      sub: SUBJECT,
      exp: seconds + 3600,
      iat: seconds,
      email: "writer@example.com",
      name: "Example Writer",
      ...(nonce ? { nonce } : {}),
      ...harness.idTokenClaims,
    });
    return {
      status: 200,
      json: {
        access_token: `access-${issued}`,
        refresh_token: `refresh-${issued}`,
        id_token: idToken,
        token_type: "Bearer",
        expires_in: 3600,
        earliest_refresh_at: seconds + 3240,
        scope: harness.grantedScopes.join(" "),
      },
    };
  };

  const http: ChatGptHttp = {
    async postForm(url, fields) {
      harness.posts.push({ url, fields });
      if (url === TOKEN && fields.grant_type === "authorization_code") {
        return issueTokens(fields.client_id, lastAuthorize?.searchParams.get("nonce") ?? null);
      }
      if (url === TOKEN && fields.grant_type === "refresh_token") return harness.onRefresh(fields);
      if (url === REVOKE) return harness.onRevoke(fields);
      return { status: 404, json: null };
    },
    async getJson(url, headers) {
      if (url === DISCOVERY_URL) return { status: 200, json: DISCOVERY };
      if (url === JWKS) return { status: 200, json: harness.jwks() };
      if (url === MODELS_URL) return harness.onModels(headers);
      return { status: 404, json: null };
    },
  };

  const listen = async (port: number): Promise<LoopbackListener> => {
    harness.listenedPorts.push(port);
    if (harness.busyPorts.has(port)) {
      const message = `listen EADDRINUSE: address already in use 127.0.0.1:${port}`;
      throw Object.assign(new Error(message), { code: "EADDRINUSE" });
    }
    const callback = new Promise<URLSearchParams>((resolve, reject) => {
      pending = { resolve, reject, closed: false };
    });
    callback.catch(() => undefined);
    const own = pending!;
    return {
      port: port === 0 ? 50123 : port,
      callback,
      close: () => {
        if (!own.closed) own.reject(new SignInEndedError("cancelled"));
        own.closed = true;
      },
    };
  };

  const deps: ChatGptAccountDeps = {
    secrets,
    linkedSecretId: () => linked.id,
    setLinkedSecretId: async (id) => {
      linked.id = id;
    },
    http,
    listen,
    modelRows: () => harness.rows,
    saveModels: async (rows) => {
      harness.rows = rows;
    },
    openBrowser: (url) => {
      lastAuthorize = new URL(url);
      harness.opened.push(url);
      browserWaiter?.(lastAuthorize);
      browserWaiter = null;
    },
    now: () => clock.now,
  };

  const harness: Harness = {
    account: new ChatGptAccount(deps),
    secrets,
    signer: key,
    clock,
    linked,
    posts: [],
    listenedPorts: [],
    opened: [],
    busyPorts: new Set(),
    grantedScopes: [...SCOPES],
    idTokenClaims: {},
    onRefresh: (fields) => issueTokens(fields.client_id, null),
    onRevoke: () => ({ status: 200, json: null }),
    jwks: () => ({ keys: [key.jwk] }),
    onModels: () => ({ status: 200, json: PLAN_MODELS }),
    rows: [],
    browserOpened: () =>
      new Promise((resolve) => {
        browserWaiter = resolve;
      }),
    deliver(params) {
      const own = pending!;
      own.closed = true;
      own.resolve(new URLSearchParams(params));
    },
    timeOut() {
      const own = pending!;
      own.closed = true;
      own.reject(new SignInEndedError("timed-out"));
    },
    listenerClosed: () => pending?.closed ?? false,
    async signInNew() {
      const opened = harness.browserOpened();
      const outcome = harness.account.signIn();
      const url = await opened;
      harness.deliver({
        code: "code-1",
        state: url.searchParams.get("state") ?? "",
        scope: harness.grantedScopes.join(" "),
        iss: ISSUER,
        ...(url.searchParams.get("client_id") === "dynamic_agent_client"
          ? { client_id: ISSUED_CLIENT_ID }
          : {}),
      });
      return outcome;
    },
  };
  return harness;
}
