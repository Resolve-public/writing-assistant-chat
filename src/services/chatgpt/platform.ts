import { requestUrl } from "obsidian";
import type { ChatGptHttp, HttpReply } from "./ChatGptAccount";

/**
 * The account's network and browser, over Obsidian. `requestUrl` is not subject to
 * CORS (M13) and, with `throw: false`, returns error statuses as replies, which the
 * token flows need: a refresh's `invalid_grant` is an answer, not a transport failure.
 */
export const obsidianChatGptHttp: ChatGptHttp = {
  async postForm(url, fields) {
    return toReply(
      await requestUrl({
        url,
        method: "POST",
        contentType: "application/x-www-form-urlencoded",
        body: new URLSearchParams(fields).toString(),
        throw: false,
      }),
    );
  },
  async getJson(url, headers) {
    return toReply(
      await requestUrl({ url, method: "GET", ...(headers ? { headers } : {}), throw: false }),
    );
  },
};

/** Opens the system browser. Never logs the URL: it can carry an ID token hint. */
export function openInSystemBrowser(url: string): void {
  window.open(url);
}

function toReply(response: { status: number; text: string }): HttpReply {
  let json: unknown = null;
  try {
    json = response.text ? JSON.parse(response.text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}
