import * as http from "http";
import { CALLBACK_PATH } from "./oauth";

/**
 * The loopback listener the browser returns to after sign-in (RFC-0019 decision 17).
 * It binds 127.0.0.1 only, answers one callback, and is started before the browser
 * opens so the reply cannot arrive at a closed port.
 */
export interface LoopbackListener {
  port: number;
  /** Resolves with the callback's query; rejects on close or timeout. */
  callback: Promise<URLSearchParams>;
  /** Stops listening. A callback still pending rejects with {@link SignInEndedError}. */
  close(): void;
}

export type ListenFn = (port: number, timeoutMs: number) => Promise<LoopbackListener>;

/** Why a pending callback ended without arriving. */
export class SignInEndedError extends Error {
  constructor(readonly why: "cancelled" | "timed-out") {
    super(why === "cancelled" ? "Sign-in cancelled." : "Sign-in timed out.");
    this.name = "SignInEndedError";
  }
}

const REPLY_PAGE =
  "Sign-in finished. You can close this tab and return to Obsidian.";

/**
 * Binds `port` (0 for any free one). Rejects with the socket error when the port is
 * taken, so the caller can name the port in its message.
 */
export function listenForCallback(port: number, timeoutMs: number): Promise<LoopbackListener> {
  return new Promise((resolveListen, rejectListen) => {
    let settled = false;
    let resolveCallback: (query: URLSearchParams) => void = () => undefined;
    let rejectCallback: (error: Error) => void = () => undefined;
    const callback = new Promise<URLSearchParams>((resolve, reject) => {
      resolveCallback = resolve;
      rejectCallback = reject;
    });
    // A rejection nobody awaits yet (cancel before the caller attached) is not a crash.
    callback.catch(() => undefined);

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== CALLBACK_PATH || settled) {
        res.writeHead(404).end();
        return;
      }
      settled = true;
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(REPLY_PAGE);
      resolveCallback(url.searchParams);
    });

    let timer: number | null = null;
    const end = (why: SignInEndedError["why"] | null): void => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
      server.close();
      if (!settled && why !== null) {
        settled = true;
        rejectCallback(new SignInEndedError(why));
      }
    };

    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      timer = window.setTimeout(() => end("timed-out"), timeoutMs);
      const address = server.address();
      resolveListen({
        port: typeof address === "object" && address ? address.port : port,
        callback,
        close: () => end("cancelled"),
      });
    });
  });
}
