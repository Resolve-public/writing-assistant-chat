import * as http from "http";
import { afterEach, describe, expect, it } from "vitest";
import { ApiHttpError } from "../../../src/api/apiHttpError";
import { streamNode } from "../../../src/api/streamingTransport";

/** A real local server: these tests exercise Node's HTTP stack, not a stand-in for it. */
let server: http.Server | null = null;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

async function serve(handler: http.RequestListener): Promise<string> {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return `http://127.0.0.1:${port}/v1/responses`;
}

async function drain(stream: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const delta of stream) out.push(delta);
  return out;
}

describe("streamNode", () => {
  it("fails with a structured ApiHttpError, as streamFetch does", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: "Limit", code: "subscription_sharing_usage_limit_exceeded" },
        }),
      );
    });
    const error = await drain(streamNode(url, "{}")).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiHttpError);
    expect(error).toMatchObject({
      status: 429,
      code: "subscription_sharing_usage_limit_exceeded",
      message: "HTTP 429: Limit",
    });
  });

  it("reads a { detail } admission body", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "Region not supported" }));
    });
    await expect(drain(streamNode(url, "{}"))).rejects.toMatchObject({
      status: 403,
      message: "HTTP 403: Region not supported",
    });
  });

  it("fails the stream when the event listener throws, instead of throwing uncaught", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"type":"response.failed"}\n\n');
      // Held open: only the listener's failure can end this stream.
    });
    const refusal = new Error("in-stream refusal");
    await expect(
      drain(
        streamNode(url, "{}", undefined, undefined, () => null, () => {
          throw refusal;
        }),
      ),
    ).rejects.toBe(refusal);
  });

  it("streams deltas and hands every payload to the listener", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('data: {"delta":"Hel"}\n\ndata: {"delta":"lo"}\n\n');
    });
    const seen: unknown[] = [];
    const deltas = await drain(
      streamNode(
        url,
        "{}",
        undefined,
        undefined,
        (json) => (json as { delta?: string }).delta ?? null,
        (json) => seen.push(json),
      ),
    );
    expect(deltas).toEqual(["Hel", "lo"]);
    expect(seen).toHaveLength(2);
  });
});
