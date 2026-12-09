import * as http from "http";
import * as https from "https";
import type { RequestMethod } from "./types";
import { withRetry } from "./retry";
import { apiHttpErrorFromBody } from "./apiHttpError";

export function createAbortError(): Error {
  const error = new Error("The request was aborted.");
  error.name = "AbortError";
  return error;
}

/**
 * Derives a signal that aborts when either `parent` aborts or `ms` elapses, whichever
 * comes first. Used to give the LM Studio model-list probe a fast-fail connection budget:
 * `nodeRequest` sets no socket timeout, so an unreachable host that silently drops the SYN
 * (firewall, wrong non-localhost IP, sleeping remote box) would otherwise hang for the full
 * OS connect timeout. Timing out aborts, and an AbortError is non-retryable, so the probe
 * fails once instead of amplifying the wait across the retry backoff. Call `cleanup()` when
 * the request settles so the timer never outlives it.
 */
export function createTimeoutSignal(
  ms: number,
  parent?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(createAbortError()), ms);

  const onParentAbort = () => {
    window.clearTimeout(timer);
    controller.abort(parent?.reason instanceof Error ? parent.reason : createAbortError());
  };

  if (parent?.aborted) {
    onParentAbort();
  } else {
    parent?.addEventListener("abort", onParentAbort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      window.clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

export function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Throws `error` when it is non-null, otherwise returns. The streaming transports
 * accumulate a possible failure into a closure-assigned `let error: Error | null`, which
 * defeats control-flow narrowing at the throw site: TypeScript reads the `= null`
 * initializer, so a direct `if (error) throw error` trips `only-throw-error` (the
 * constrained type still includes `null`). Passing the value through a parameter rebinds
 * it to a fresh `Error | null` that narrows cleanly, with no runtime change.
 */
export function throwIfError(error: Error | null): void {
  if (error) throw error;
}

export function createModelListError(nativeError: unknown, openAIError: unknown): Error {
  return new Error(
    `Failed to fetch models from LM Studio. Native /api/v1/models error: ${formatError(
      nativeError
    )}. OpenAI-compatible /v1/models error: ${formatError(openAIError)}.`
  );
}

export function nodeRequest(
  method: RequestMethod,
  baseUrl: string,
  path: string,
  body?: string,
  signal?: AbortSignal,
  headers?: Record<string, string>
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const url = new URL(`${baseUrl}${path}`);
    const lib = url.protocol === "https:" ? https : http;

    const options: http.RequestOptions = {
      hostname: url.hostname,
      port: parseInt(url.port, 10) || (url.protocol === "https:" ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      headers: {
        "Content-Type": "application/json",
        ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
        ...headers,
      },
    };

    const req = lib.request(options, (res) => {
      let data = "";
      res.on("data", (chunk: Buffer) => (data += chunk.toString()));
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 400) {
          const truncated = data.length > 200 ? data.slice(0, 200) + "…" : data;
          reject(new Error(`HTTP ${res.statusCode}: ${truncated}`));
          return;
        }
        resolve(data);
      });
      res.on("error", reject);
    });

    const abortHandler = () => {
      req.destroy(createAbortError());
    };

    signal?.addEventListener("abort", abortHandler, { once: true });
    req.on("close", () => signal?.removeEventListener("abort", abortHandler));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

export interface NodeRequestWithHeadersResult {
  body: string;
  headers: Record<string, string>;
}

export function nodeRequestWithHeaders(
  method: RequestMethod,
  baseUrl: string,
  path: string,
  body?: string,
  signal?: AbortSignal,
  headers?: Record<string, string>
): Promise<NodeRequestWithHeadersResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const url = new URL(`${baseUrl}${path}`);
    const lib = url.protocol === "https:" ? https : http;

    const options: http.RequestOptions = {
      hostname: url.hostname,
      port: parseInt(url.port, 10) || (url.protocol === "https:" ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      headers: {
        "Content-Type": "application/json",
        ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
        ...headers,
      },
    };

    const req = lib.request(options, (res) => {
      let data = "";
      res.on("data", (chunk: Buffer) => (data += chunk.toString()));
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 400) {
          const truncated = data.length > 200 ? data.slice(0, 200) + "…" : data;
          reject(new Error(`HTTP ${res.statusCode}: ${truncated}`));
          return;
        }
        const responseHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === "string") {
            responseHeaders[key] = value;
          }
        }
        resolve({ body: data, headers: responseHeaders });
      });
      res.on("error", reject);
    });

    const abortHandler = () => {
      req.destroy(createAbortError());
    };

    signal?.addEventListener("abort", abortHandler, { once: true });
    req.on("close", () => signal?.removeEventListener("abort", abortHandler));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

export async function fetchRequest(
  method: RequestMethod,
  baseUrl: string,
  path: string,
  body?: string,
  signal?: AbortSignal,
  headers?: Record<string, string>
): Promise<string> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(body ? { body } : {}),
    signal,
    redirect: "error",
  });
  if (!res.ok) {
    const errorBody = await res.text().catch(() => "");
    throw apiHttpErrorFromBody(res.status, errorBody);
  }
  return res.text();
}

export async function request(
  method: RequestMethod,
  baseUrl: string,
  path: string,
  bypassCors: boolean,
  body?: string,
  signal?: AbortSignal,
  headers?: Record<string, string>
): Promise<string> {
  return withRetry(
    () => bypassCors
      ? nodeRequest(method, baseUrl, path, body, signal, headers)
      : fetchRequest(method, baseUrl, path, body, signal, headers),
    { signal },
  );
}

export async function requestJson(
  method: RequestMethod,
  baseUrl: string,
  path: string,
  bypassCors: boolean,
  body?: string,
  signal?: AbortSignal,
  headers?: Record<string, string>
): Promise<unknown> {
  return JSON.parse(await request(method, baseUrl, path, bypassCors, body, signal, headers));
}
