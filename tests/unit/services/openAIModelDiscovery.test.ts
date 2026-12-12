import * as http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenAIModelCache } from "../../../src/shared/types";
import {
  OpenAIModelDiscovery,
  type OpenAIModelDiscoveryDeps,
} from "../../../src/services/OpenAIModelDiscovery";
import { listOpenAIModelIds } from "../../../src/providers/registry";
import { MissingCredentialError } from "../../../src/providers/credentials";
import { ApiHttpError } from "../../../src/api/apiHttpError";
import {
  OpenAIResponsesClient,
  apiKeyResponsesProfile,
} from "../../../src/api/OpenAIResponsesClient";

/**
 * Account model discovery, Stage 2: the service that lists the `openai` provider's models and
 * saves them, and the real path a listing takes to the network.
 */

const OPENAI = "https://api.openai.com/v1";

function discovery(overrides: Partial<OpenAIModelDiscoveryDeps> = {}) {
  const saved: OpenAIModelCache[] = [];
  const asked: string[] = [];
  let address = OPENAI;
  const service = new OpenAIModelDiscovery({
    baseUrl: () => address,
    list: (baseUrl) => {
      asked.push(baseUrl);
      return Promise.resolve(["gpt-a", "gpt-b"]);
    },
    save: (cache) => {
      saved.push(cache);
      return Promise.resolve();
    },
    now: () => 1_765_000_000_000,
    ...overrides,
  });
  return { service, saved, asked, setAddress: (url: string) => (address = url) };
}

describe("a listing that succeeds", () => {
  it("saves the ids under the address it asked, with the time", async () => {
    const { service, saved, asked } = discovery();
    expect(await service.refresh()).toEqual({ ok: true, count: 2 });
    expect(asked).toEqual([OPENAI]);
    expect(saved).toEqual([
      { modelIds: ["gpt-a", "gpt-b"], baseUrl: OPENAI, discoveredAt: 1_765_000_000_000 },
    ]);
    expect(service.lastOutcome()).toEqual({ ok: true, count: 2 });
  });
});

describe("a listing that fails keeps the saved list", () => {
  const cases: Array<[string, unknown, string]> = [
    ["no key linked", new MissingCredentialError("OpenAI"), "no-key"],
    ["the key refused", new ApiHttpError(401, "Incorrect API key provided"), "refused"],
    ["the key not allowed", new ApiHttpError(403, "Forbidden"), "refused"],
    ["the network down", new TypeError("fetch failed"), "failed"],
    ["the server failing", new ApiHttpError(500, "Internal error"), "failed"],
  ];
  for (const [name, error, reason] of cases) {
    it(`when ${name}`, async () => {
      const { service, saved } = discovery({ list: () => Promise.reject(error) });
      const outcome = await service.refresh();
      expect(outcome).toMatchObject({ ok: false, reason });
      expect(saved).toEqual([]);
      expect(service.lastOutcome()).toEqual(outcome);
    });
  }

  it("when the address lists no models at all", async () => {
    const { service, saved } = discovery({ list: () => Promise.resolve([]) });
    expect(await service.refresh()).toMatchObject({ ok: false, reason: "failed" });
    expect(saved).toEqual([]);
  });

  it("when saving fails, without throwing", async () => {
    const { service } = discovery({ save: () => Promise.reject(new Error("disk full")) });
    expect(await service.refresh()).toEqual({ ok: false, reason: "failed", detail: "disk full" });
  });
});

describe("listings that overlap", () => {
  it("join one already running for the same address", async () => {
    let release: (ids: string[]) => void = () => undefined;
    let calls = 0;
    const { service, saved } = discovery({
      list: () => {
        calls += 1;
        return new Promise((resolve) => (release = resolve));
      },
    });
    const first = service.refresh();
    const second = service.refresh();
    release(["gpt-a"]);
    expect(await first).toEqual(await second);
    expect(calls).toBe(1);
    expect(saved).toHaveLength(1);
  });

  it("run again for a new address, each saved under its own", async () => {
    const releases: Array<(ids: string[]) => void> = [];
    const { service, saved, setAddress } = discovery({
      list: () => new Promise((resolve) => releases.push(resolve)),
    });
    const first = service.refresh();
    setAddress("https://gateway.example.test/v1");
    const second = service.refresh();
    expect(releases).toHaveLength(2);
    releases[1](["house-model"]);
    releases[0](["gpt-a"]);
    await Promise.all([first, second]);
    expect(saved.map((cache) => [cache.baseUrl, cache.modelIds])).toEqual([
      ["https://gateway.example.test/v1", ["house-model"]],
      [OPENAI, ["gpt-a"]],
    ]);
  });
});

// ---------------------------------------------------------------------------
// The real path: the provider's client over the renderer transport, against a local server.
// ---------------------------------------------------------------------------

let server: http.Server | null = null;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

interface Seen {
  method?: string;
  url?: string;
  authorization?: string;
}

async function serve(status: number, body: unknown, seen: Seen[]): Promise<string> {
  server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return `http://127.0.0.1:${port}/v1`;
}

const LIST = {
  object: "list",
  data: [
    { id: "gpt-a", object: "model", created: 1, owned_by: "system" },
    { id: "house-model", object: "model", created: 2, owned_by: "system" },
  ],
};

describe("listOpenAIModelIds over the real transport", () => {
  it("asks GET /models with the key and returns the ids (gateway client)", async () => {
    const seen: Seen[] = [];
    const baseUrl = await serve(200, LIST, seen);
    expect(await listOpenAIModelIds(baseUrl, () => "sk-test-key")).toEqual([
      "gpt-a",
      "house-model",
    ]);
    expect(seen).toEqual([
      { method: "GET", url: "/v1/models", authorization: "Bearer sk-test-key" },
    ]);
  });

  it("asks GET /models with the key and returns the ids (OpenAI's Responses client)", async () => {
    // The default address's client, pointed at the local server: the same profile, header
    // and list parsing a listing at api.openai.com goes through.
    const seen: Seen[] = [];
    const baseUrl = await serve(200, LIST, seen);
    const client = new OpenAIResponsesClient(apiKeyResponsesProfile(() => "sk-test-key", baseUrl));
    expect((await client.listModels()).map((model) => model.id)).toEqual(["gpt-a", "house-model"]);
    expect(seen).toEqual([
      { method: "GET", url: "/v1/models", authorization: "Bearer sk-test-key" },
    ]);
  });

  it("sends nothing when no key is linked", async () => {
    const seen: Seen[] = [];
    const baseUrl = await serve(200, LIST, seen);
    await expect(listOpenAIModelIds(baseUrl, () => null)).rejects.toBeInstanceOf(
      MissingCredentialError,
    );
    expect(seen).toEqual([]);
  });

  it("reports a refused key as refused, through the service, keeping the saved list", async () => {
    const seen: Seen[] = [];
    const baseUrl = await serve(
      401,
      { error: { message: "Incorrect API key provided", type: "invalid_request_error" } },
      seen,
    );
    const saved: OpenAIModelCache[] = [];
    const service = new OpenAIModelDiscovery({
      baseUrl: () => baseUrl,
      list: (url) => listOpenAIModelIds(url, () => "sk-wrong"),
      save: (cache) => {
        saved.push(cache);
        return Promise.resolve();
      },
    });
    expect(await service.refresh()).toMatchObject({ ok: false, reason: "refused" });
    expect(saved).toEqual([]);
    expect(seen).toHaveLength(1);
  });
});
