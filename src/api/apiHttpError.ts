/**
 * An HTTP error from a provider API, with the fields of its JSON error body kept
 * structured. The message keeps the `HTTP <status>: <API message>` form the rest of the
 * plugin reads (retry classification, the timeline), while `code`, `param` and `type`
 * let a client recognise a specific refusal without parsing English prose.
 */
export class ApiHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string | null = null,
    readonly param: string | null = null,
    readonly type: string | null = null,
  ) {
    super(message);
    this.name = "ApiHttpError";
  }
}

/** A non-JSON body longer than this is a page, not a message, and is left out. */
const RAW_BODY_LIMIT = 200;

/**
 * Builds the error for a failed response from its status and body text. Reads OpenAI's
 * `{ error: { message, code, param, type } }`, the bare `{ error: "..." }` form and the
 * plan route's `{ detail: "..." }`; any other short body is appended as it is.
 */
export function apiHttpErrorFromBody(status: number, bodyText: string): ApiHttpError {
  const prefix = `HTTP ${status}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    const raw = bodyText.trim();
    const tail = raw.length > 0 && raw.length < RAW_BODY_LIMIT ? `: ${raw}` : "";
    return new ApiHttpError(status, prefix + tail);
  }
  const error = (parsed as { error?: unknown } | null)?.error;
  if (typeof error === "string") return new ApiHttpError(status, `${prefix}: ${error}`);
  // The ChatGPT plan route admits or refuses a request before Responses starts, with a
  // `{ "detail": "..." }` body: diagnostic text, not a code (Sign in with ChatGPT docs).
  const detail = (parsed as { detail?: unknown } | null)?.detail;
  if (error === undefined && typeof detail === "string" && detail.length > 0) {
    return new ApiHttpError(status, `${prefix}: ${detail}`);
  }
  if (typeof error !== "object" || error === null) return new ApiHttpError(status, prefix);
  const fields = error as Record<string, unknown>;
  const text = (key: string) => (typeof fields[key] === "string" ? fields[key] : null);
  const message = text("message");
  return new ApiHttpError(
    status,
    message ? `${prefix}: ${message}` : prefix,
    text("code"),
    text("param"),
    text("type"),
  );
}
