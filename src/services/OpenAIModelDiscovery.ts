import type { OpenAIModelCache } from "../shared/types";
import { ApiHttpError } from "../api/apiHttpError";
import { MissingCredentialError } from "../providers/credentials";
import { sameBaseUrl } from "../providers/descriptors";

/**
 * How one listing went. A failure leaves the saved list as it was, so the picker keeps the
 * last models the address served rather than emptying or falling back to the full catalog.
 */
export type OpenAIModelRefreshOutcome =
  | { ok: true; count: number }
  | {
      ok: false;
      /** `no-key`: nothing linked. `refused`: the address rejected the key. `failed`: anything else. */
      reason: "no-key" | "refused" | "failed";
      detail: string;
    };

export interface OpenAIModelDiscoveryDeps {
  /** The `openai` provider's address now. */
  baseUrl(): string;
  /** The ids the address lists (`listOpenAIModelIds` in the app). */
  list(baseUrl: string): Promise<string[]>;
  /** Persist a successful listing. */
  save(cache: OpenAIModelCache): Promise<void>;
  now?(): number;
}

/**
 * Keeps `openAIModelCache` current: which models the key's account (or a gateway) serves
 * (account model discovery plan, Stage 2). One `GET /models`, no inference. The read path in
 * `selectableModels.ts` decides what the list means; this only fetches and saves it.
 */
export class OpenAIModelDiscovery {
  private inFlight: { baseUrl: string; run: Promise<OpenAIModelRefreshOutcome> } | null = null;
  private last: OpenAIModelRefreshOutcome | null = null;

  constructor(private readonly deps: OpenAIModelDiscoveryDeps) {}

  /** The outcome of the latest finished listing this session, or null before the first. */
  lastOutcome(): OpenAIModelRefreshOutcome | null {
    return this.last;
  }

  /**
   * List the current address's models and save them. A listing already running for the same
   * address is joined rather than repeated; one for another address runs anyway, and each
   * saves under the address it asked, so the read path uses only the one that matches.
   */
  refresh(): Promise<OpenAIModelRefreshOutcome> {
    const baseUrl = this.deps.baseUrl();
    if (this.inFlight && sameBaseUrl(this.inFlight.baseUrl, baseUrl)) return this.inFlight.run;
    const run = this.run(baseUrl).then((outcome) => {
      if (this.inFlight?.run === run) this.inFlight = null;
      this.last = outcome;
      return outcome;
    });
    this.inFlight = { baseUrl, run };
    return run;
  }

  private async run(baseUrl: string): Promise<OpenAIModelRefreshOutcome> {
    try {
      const ids = await this.deps.list(baseUrl);
      // An answer naming no models at all is not trusted to empty the picker.
      if (ids.length === 0) {
        return { ok: false, reason: "failed", detail: "The address listed no models." };
      }
      await this.deps.save({
        modelIds: ids,
        baseUrl,
        discoveredAt: (this.deps.now ?? Date.now)(),
      });
      return { ok: true, count: ids.length };
    } catch (error) {
      return failure(error);
    }
  }
}

function failure(error: unknown): OpenAIModelRefreshOutcome {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof MissingCredentialError) return { ok: false, reason: "no-key", detail };
  if (error instanceof ApiHttpError && (error.status === 401 || error.status === 403)) {
    return { ok: false, reason: "refused", detail };
  }
  return { ok: false, reason: "failed", detail };
}
