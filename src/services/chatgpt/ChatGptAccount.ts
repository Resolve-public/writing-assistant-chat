import type { CompletionModel } from "../../shared/types";
import type { OpenAIRequestFacts } from "../../providers/catalog";
import type {
  ChatGptSession,
  CredentialState,
  SecretWriter,
} from "../../providers/credentials";
import { CHATGPT_SECRET_IDS } from "../../providers/credentials";
import { readDisplayClaims, verifyIdToken } from "./idToken";
import type { ListenFn, LoopbackListener } from "./loopback";
import { parseChatGptModels } from "./models";
import { SignInEndedError } from "./loopback";
import {
  CALLBACK_PATH,
  DISCOVERY_URL,
  FIRST_REGISTRATION_PORT,
  RESOURCE,
  SIGN_IN_TIMEOUT_MS,
  buildAuthorizeUrl,
  isTerminalRefreshCode,
  newAttemptSecrets,
  oauthErrorCode,
  oauthErrorDescription,
  parseDiscovery,
  parseTokenResponse,
  readCallback,
  refreshAfter,
  rotateTokens,
} from "./oauth";
import type { DiscoveryDocument } from "./oauth";
import {
  hasPlanScope,
  newRegistration,
  parseRegistration,
  parseTokens,
  serializeRecord,
} from "./records";
import type { ChatGptRegistration, ChatGptTokens } from "./records";

/**
 * What the Providers card shows.
 * - `signed-out`: no token secret linked.
 * - `signing-in`: the listener is open and the browser is at OpenAI.
 * - `ready`: tokens held, plan usage granted.
 * - `plan-not-granted`: signed in without `chatgpt.tokens.use.direct` (Sign in with ChatGPT docs).
 * - `access-removed`: a refresh or request answered a terminal code this session (RFC-0019 gate 2).
 * - `missing`: a linked id whose secret is gone (a synced vault, or the Keychain tab).
 */
export type ChatGptAccountState =
  | "signed-out"
  | "signing-in"
  | "ready"
  | "plan-not-granted"
  | "access-removed"
  | "missing";

export type SignInOutcome =
  | { ok: true; state: "plan-not-granted" }
  /** `models` is the model listing that followed; a failure leaves the sign-in good. */
  | { ok: true; state: "ready"; models: ModelRefreshOutcome }
  | {
      ok: false;
      reason: "denied" | "cancelled" | "timed-out" | "port-busy" | "in-progress" | "failed";
      message: string;
    };

export interface SignOutOutcome {
  /** False when tokens were held and OpenAI did not confirm their revocation. */
  confirmed: boolean;
}

/** A form POST or JSON GET reply, whatever its status. Throws only when nothing came back. */
export interface HttpReply {
  status: number;
  json: unknown;
}

export interface ChatGptHttp {
  postForm(url: string, fields: Record<string, string>): Promise<HttpReply>;
  getJson(url: string, headers?: Record<string, string>): Promise<HttpReply>;
}

export type ModelRefreshOutcome = { ok: true; count: number } | { ok: false; message: string };

export interface ChatGptAccountDeps {
  secrets: SecretWriter;
  /** `providerSettings.chatgpt.credentialSecretId`: the token secret's id, "" when signed out. */
  linkedSecretId(): string;
  /** Persists the linkage, so enablement can gate on it without reading secret storage. */
  setLinkedSecretId(id: string): Promise<void>;
  http: ChatGptHttp;
  listen: ListenFn;
  /** Opens the system browser. Must not log the URL: it can carry an ID token hint. */
  openBrowser(url: string): void;
  /** The discovered rows (`chatGptModelCache.completion`). */
  modelRows(): CompletionModel[];
  /** Replaces the discovered rows and persists them. */
  saveModels(rows: CompletionModel[]): Promise<void>;
  now?: () => number;
}

/**
 * Why {@link ChatGptAccount.bearer} has no token to give. `retryable` marks the one
 * kind a later attempt can fix on its own: OpenAI was unreachable past expiry.
 */
export class ChatGptAccountError extends Error {
  constructor(
    readonly kind:
      | "signed-out"
      | "missing"
      | "plan-not-granted"
      | "access-removed"
      | "invalid-client"
      | "unreachable",
    message: string,
  ) {
    super(message);
    this.name = "ChatGptAccountError";
  }

  get retryable(): boolean {
    return this.kind === "unreachable";
  }
}

const SIGN_IN_AGAIN = "Sign in with ChatGPT again in Settings -> Providers.";

/**
 * The user's ChatGPT account (RFC-0019 decisions 16, 17 and 24 to 27).
 *
 * Owns the two secrets and the sign-in, refresh and sign-out flows. Requests ask
 * {@link bearer} for a token at the moment they are made; nothing else reads the
 * token secret.
 */
export class ChatGptAccount implements ChatGptSession {
  private pendingListener: LoopbackListener | null = null;
  private signingIn = false;
  private accessRemoved = false;
  private refreshing: Promise<string> | null = null;
  private discovery: DiscoveryDocument | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: ChatGptAccountDeps) {
    this.now = deps.now ?? Date.now;
  }

  state(): ChatGptAccountState {
    if (this.signingIn) return "signing-in";
    if (this.deps.linkedSecretId().length === 0) {
      return this.accessRemoved ? "access-removed" : "signed-out";
    }
    const tokens = this.readTokens();
    if (!tokens) return "missing";
    return hasPlanScope(tokens) ? "ready" : "plan-not-granted";
  }

  /**
   * The keyed providers' three states, mirroring {@link bearer}: "ok" exactly when a
   * request can get a token without the user signing in.
   */
  credentialState(): CredentialState {
    switch (this.state()) {
      case "ready":
        return "ok";
      case "missing":
        return "missing";
      case "signed-out":
      case "signing-in":
      case "plan-not-granted":
      case "access-removed":
        return "unlinked";
    }
  }

  /** The discovered row's facts: no sampling on the plan route, efforts as discovered. */
  requestFacts(modelId: string): OpenAIRequestFacts | null {
    const row = this.deps.modelRows().find((candidate) => candidate.modelId === modelId);
    return row ? { sampling: false, reasoningEfforts: row.reasoningEfforts ?? [] } : null;
  }

  /**
   * Discovery (RFC-0019 decision 13): one `GET /v1/models` with the account's bearer. A failure
   * keeps the rows already held.
   */
  async refreshModels(): Promise<ModelRefreshOutcome> {
    try {
      const token = await this.bearer();
      const reply = await this.deps.http.getJson(`${RESOURCE}/models`, {
        Authorization: `Bearer ${token}`,
      });
      const rows = reply.status === 200 ? parseChatGptModels(reply.json) : null;
      if (!rows) {
        return {
          ok: false,
          message: `OpenAI did not list the plan's models (HTTP ${reply.status}).`,
        };
      }
      await this.deps.saveModels(rows);
      return { ok: true, count: rows.length };
    } catch (error) {
      return { ok: false, message: describe(error) };
    }
  }

  /** The signed-in account's display facts, for the card. */
  account(): { email: string | null; name: string | null } | null {
    const tokens = this.readTokens();
    return tokens ? { email: tokens.email, name: tokens.name } : null;
  }

  /**
   * The access token for a request, refreshed first when `earliest_refresh_at` has
   * passed (RFC-0019 decision 25). Concurrent callers share one refresh.
   */
  async bearer(): Promise<string> {
    const tokens = this.readTokens();
    if (!tokens) throw this.unavailableError();
    if (!hasPlanScope(tokens)) {
      throw new ChatGptAccountError(
        "plan-not-granted",
        "ChatGPT plan usage is not allowed for this sign-in. Allow it in Settings -> Providers.",
      );
    }
    if (this.now() < tokens.refreshAfter) return tokens.accessToken;
    this.refreshing ??= this.refresh(tokens).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /**
   * A request was refused as unauthorised (`token_revoked`, measured in RFC-0019 gate 2,
   * or a 401 with no code): the token set is unusable and only the user can restore it.
   */
  async markAccessRemoved(): Promise<void> {
    await this.clearTokens();
    this.accessRemoved = true;
  }

  /**
   * Signs in through the browser (RFC-0019 decision 17). `consent` asks OpenAI to show the consent
   * screen again, the path to granting plan usage after a decline (Sign in with ChatGPT docs).
   */
  async signIn(options: { consent?: boolean } = {}): Promise<SignInOutcome> {
    if (this.signingIn) {
      return {
        ok: false,
        reason: "in-progress",
        message: "A sign-in is already open in your browser.",
      };
    }
    this.signingIn = true;
    try {
      return await this.runSignIn(options.consent === true);
    } catch (error) {
      return failed(`The sign-in did not finish (${describe(error)}).`);
    } finally {
      this.signingIn = false;
      this.pendingListener = null;
    }
  }

  /** Ends a sign-in waiting on the browser. Safe to call when none is open. */
  cancelSignIn(): void {
    this.pendingListener?.close();
  }

  /**
   * Revokes the refresh token, then clears the token set here whether or not OpenAI
   * confirmed: revocation leaves the access token valid (RFC-0019 gate 2), so local clearing
   * is what actually signs out. The registration stays.
   */
  async signOut(): Promise<SignOutOutcome> {
    this.cancelSignIn();
    const tokens = this.readTokens();
    const registration = this.readRegistration();
    let confirmed = tokens === null;
    if (tokens && registration?.clientId) {
      try {
        const discovery = await this.loadDiscovery();
        if (discovery.revocationEndpoint) {
          const reply = await this.deps.http.postForm(discovery.revocationEndpoint, {
            token: tokens.refreshToken,
            token_type_hint: "refresh_token",
            client_id: registration.clientId,
          });
          confirmed = reply.status === 200;
        }
      } catch {
        confirmed = false;
      }
    }
    await this.clearTokens();
    this.accessRemoved = false;
    return { confirmed };
  }

  /** Plugin unload: close a listener still waiting on the browser. */
  destroy(): void {
    this.cancelSignIn();
  }

  // -------------------------------------------------------------------------
  // Sign-in
  // -------------------------------------------------------------------------

  private async runSignIn(consent: boolean): Promise<SignInOutcome> {
    const registration = this.ensureRegistration();
    const reauthorizing = registration.clientId !== null;

    let listener: LoopbackListener;
    try {
      listener = await this.deps.listen(
        reauthorizing ? 0 : FIRST_REGISTRATION_PORT,
        SIGN_IN_TIMEOUT_MS,
      );
    } catch (error) {
      if (!reauthorizing) {
        return {
          ok: false,
          reason: "port-busy",
          message:
            `The first sign-in needs port ${FIRST_REGISTRATION_PORT} on this computer, and ` +
            "another program is using it. Close that program (often another app signing in " +
            "to ChatGPT) and try again.",
        };
      }
      return failed(`Could not open a local port for the sign-in (${describe(error)}).`);
    }
    this.pendingListener = listener;

    let discovery: DiscoveryDocument;
    try {
      discovery = await this.loadDiscovery();
    } catch (error) {
      listener.close();
      return failed(`Could not reach OpenAI's sign-in service (${describe(error)}).`);
    }

    const attempt = await newAttemptSecrets();
    const redirectUri = `http://127.0.0.1:${listener.port}${CALLBACK_PATH}`;
    this.deps.openBrowser(
      buildAuthorizeUrl({
        authorizationEndpoint: discovery.authorizationEndpoint,
        redirectUri,
        hostId: registration.hostId,
        clientId: registration.clientId,
        idTokenHint: reauthorizing ? (this.readTokens()?.idToken ?? null) : null,
        consent,
        secrets: attempt,
      }),
    );

    let query: URLSearchParams;
    try {
      query = await listener.callback;
    } catch (error) {
      if (error instanceof SignInEndedError) {
        return error.why === "cancelled"
          ? { ok: false, reason: "cancelled", message: "Sign-in cancelled." }
          : {
              ok: false,
              reason: "timed-out",
              message: "The sign-in waited ten minutes for the browser and stopped. Try again.",
            };
      }
      return failed(describe(error));
    } finally {
      listener.close();
    }

    const callback = readCallback(query, {
      state: attempt.state,
      issuer: discovery.issuer,
      savedClientId: registration.clientId,
    });
    if (callback.kind === "denied") {
      return {
        ok: false,
        reason: "denied",
        message: "The sign-in was declined in the browser. Nothing was changed.",
      };
    }
    if (callback.kind === "rejected") {
      return failed(`The sign-in was refused because ${callback.reason}.`);
    }

    const exchange = await this.deps.http.postForm(discovery.tokenEndpoint, {
      grant_type: "authorization_code",
      client_id: callback.clientId,
      code: callback.code,
      code_verifier: attempt.verifier,
      redirect_uri: redirectUri,
      resource: RESOURCE,
    });
    const response = exchange.status === 200 ? parseTokenResponse(exchange.json) : null;
    if (!response || !response.refreshToken || !response.idToken) {
      const detail = oauthErrorDescription(exchange.json) ?? oauthErrorCode(exchange.json);
      return failed(
        `OpenAI did not issue tokens (HTTP ${exchange.status}${detail ? `, ${detail}` : ""}).`,
      );
    }

    const jwks = await this.deps.http.getJson(discovery.jwksUri);
    const receivedAt = this.now();
    const verified = await verifyIdToken(response.idToken, jwks.json, {
      issuer: discovery.issuer,
      audience: callback.clientId,
      nonce: attempt.nonce,
      now: receivedAt,
    });
    if (!verified.ok) {
      return failed(`The sign-in could not be verified because ${verified.reason}.`);
    }
    if (registration.subject !== null && verified.claims.sub !== registration.subject) {
      return failed(
        "You signed in with a different ChatGPT account from the one this vault is " +
          "registered to. Sign in with that account instead.",
      );
    }

    this.writeRegistration({
      hostId: registration.hostId,
      clientId: callback.clientId,
      subject: verified.claims.sub,
    });
    const tokens: ChatGptTokens = {
      accessToken: response.accessToken,
      refreshToken: response.refreshToken,
      idToken: response.idToken,
      expiresAt: receivedAt + response.expiresInSeconds * 1000,
      refreshAfter: refreshAfter(response, receivedAt),
      scopes: response.scopes ?? [],
      email: verified.claims.email,
      name: verified.claims.name,
    };
    this.deps.secrets.setSecret(CHATGPT_SECRET_IDS.tokens, serializeRecord(tokens));
    await this.deps.setLinkedSecretId(CHATGPT_SECRET_IDS.tokens);
    this.accessRemoved = false;
    if (!hasPlanScope(tokens)) return { ok: true, state: "plan-not-granted" };
    // The model list is the provider's catalog; a failure here leaves the sign-in good
    // and the card's refresh control to retry.
    return { ok: true, state: "ready", models: await this.refreshModels() };
  }

  // -------------------------------------------------------------------------
  // Refresh
  // -------------------------------------------------------------------------

  private async refresh(tokens: ChatGptTokens): Promise<string> {
    const clientId = this.readRegistration()?.clientId;
    if (!clientId) {
      await this.markAccessRemoved();
      throw new ChatGptAccountError(
        "access-removed",
        `This vault's ChatGPT registration is gone. ${SIGN_IN_AGAIN}`,
      );
    }

    let status: number;
    let json: unknown;
    try {
      const discovery = await this.loadDiscovery();
      ({ status, json } = await this.deps.http.postForm(discovery.tokenEndpoint, {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: tokens.refreshToken,
        resource: RESOURCE,
      }));
    } catch {
      return this.heldTokenOrUnreachable(tokens);
    }

    const response = status === 200 ? parseTokenResponse(json) : null;
    if (response) {
      const receivedAt = this.now();
      const display = response.idToken ? readDisplayClaims(response.idToken) : null;
      const rotated = rotateTokens(tokens, response, receivedAt, display);
      // Written before anything else runs: the old refresh token is spent (RFC-0019 gate 2). A
      // sign-out that landed while the refresh was in flight wins: nothing is written.
      const id = this.deps.linkedSecretId();
      if (id.length > 0) this.deps.secrets.setSecret(id, serializeRecord(rotated));
      return rotated.accessToken;
    }

    const code = oauthErrorCode(json);
    if (isTerminalRefreshCode(code)) {
      await this.markAccessRemoved();
      throw new ChatGptAccountError(
        "access-removed",
        `ChatGPT access for this vault was removed or has expired. ${SIGN_IN_AGAIN}`,
      );
    }
    if (code === "invalid_client") {
      throw new ChatGptAccountError(
        "invalid-client",
        "OpenAI no longer recognises this vault's registration (invalid_client). " +
          "This is a plugin fault, please report it.",
      );
    }
    // A 5xx or an unrecognised reply clears nothing (Sign in with ChatGPT docs).
    return this.heldTokenOrUnreachable(tokens);
  }

  private heldTokenOrUnreachable(tokens: ChatGptTokens): string {
    if (this.now() < tokens.expiresAt) return tokens.accessToken;
    throw new ChatGptAccountError(
      "unreachable",
      "Could not reach OpenAI to renew the ChatGPT sign-in. Check the connection and try again.",
    );
  }

  // -------------------------------------------------------------------------
  // Storage
  // -------------------------------------------------------------------------

  private readTokens(): ChatGptTokens | null {
    const id = this.deps.linkedSecretId();
    return id.length > 0 ? parseTokens(this.deps.secrets.getSecret(id)) : null;
  }

  private readRegistration(): ChatGptRegistration | null {
    return parseRegistration(this.deps.secrets.getSecret(CHATGPT_SECRET_IDS.registration));
  }

  /** The registration, created with a fresh host id before the first sign-in. */
  private ensureRegistration(): ChatGptRegistration {
    const existing = this.readRegistration();
    if (existing) return existing;
    const created = newRegistration(crypto.randomUUID());
    this.writeRegistration(created);
    return created;
  }

  private writeRegistration(registration: ChatGptRegistration): void {
    this.deps.secrets.setSecret(CHATGPT_SECRET_IDS.registration, serializeRecord(registration));
  }

  /**
   * Empties the token secret and unlinks it. The published secret API has no delete,
   * so an empty value is the cleared state; every reader treats it as absent.
   */
  private async clearTokens(): Promise<void> {
    const id = this.deps.linkedSecretId();
    if (id.length > 0 && this.deps.secrets.getSecret(id)) this.deps.secrets.setSecret(id, "");
    if (id.length > 0) await this.deps.setLinkedSecretId("");
  }

  private unavailableError(): ChatGptAccountError {
    switch (this.state()) {
      case "missing":
        return new ChatGptAccountError(
          "missing",
          `The ChatGPT sign-in is not stored on this device. ${SIGN_IN_AGAIN}`,
        );
      case "access-removed":
        return new ChatGptAccountError(
          "access-removed",
          `ChatGPT access for this vault was removed. ${SIGN_IN_AGAIN}`,
        );
      default:
        return new ChatGptAccountError(
          "signed-out",
          "Not signed in to ChatGPT. Sign in with ChatGPT in Settings -> Providers.",
        );
    }
  }

  private async loadDiscovery(): Promise<DiscoveryDocument> {
    if (this.discovery) return this.discovery;
    const reply = await this.deps.http.getJson(DISCOVERY_URL);
    const parsed = reply.status === 200 ? parseDiscovery(reply.json) : null;
    if (!parsed) throw new Error(`OpenID discovery answered HTTP ${reply.status}`);
    this.discovery = parsed;
    return parsed;
  }
}

function failed(message: string): SignInOutcome {
  return { ok: false, reason: "failed", message };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
