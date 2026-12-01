import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessTransport, managedBank, managedReadScope, managedSettings } from "../src/coding-agents/runtime.js";
import { AccessDeniedError, classifyOperation, requireBank, visibleBanks } from "../src/shared/bank-access.js";
import { PrincipalCredentialResolver } from "../src/shared/principal-credential-resolver.js";
import { readAcrossBanks } from "../src/shared/read-execution.js";
import { boundedRetryAfterMs, RouterRequestError, RouterTransport } from "../src/shared/router-transport.js";

const token = (id: string) => `mr_${id}_${"a".repeat(64)}`;
const access = { writeBank: "A", additionalReadBanks: ["B", "C"] };
const url = "https://router.example.test";
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  dirs.splice(0).forEach((dir) => {
    rmSync(dir, { recursive: true, force: true });
  });
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "router-test-"));
  dirs.push(dir);
  const path = join(dir, "router.json");
  const approved = join(dir, "approved");
  mkdirSync(join(approved, "subdir"), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      routerUrl: url,
      principals: {
        codex: {
          ...access,
          tokenEnv: "TEST_CODEX_TOKEN",
          mapPathToBank: { [approved]: "A" },
        },
        "claude-code": { ...access, tokenEnv: "TEST_CLAUDE_TOKEN" },
        opencode: {
          writeBank: "D",
          additionalReadBanks: ["B", "E"],
          tokenEnv: "TEST_OPEN_TOKEN",
        },
      },
    }),
  );
  vi.stubEnv("HINDSIGHT_ROUTER_CONFIG", path);
  vi.stubEnv("TEST_CODEX_TOKEN", token("codex"));
  vi.stubEnv("TEST_CLAUDE_TOKEN", token("claude"));
  vi.stubEnv("TEST_OPEN_TOKEN", token("open"));
  return path;
}
function transport(send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}))) {
  return {
    client: new RouterTransport({
      routerUrl: url,
      access,
      token: () => token("test"),
      fetch: send,
    }),
    send,
  };
}

describe("managed harness identities", () => {
  it("canonicalizes opaque bank IDs by ordinal order regardless of configured read-bank order", () => {
    const path = setup();
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.principals.codex.additionalReadBanks = ["z", "_bank", ":bank", "Z", "-bank", "a", ".bank", "0bank", "A"];
    writeFileSync(path, JSON.stringify(config));
    const directory = join(dirname(path), "approved");
    const first = managedReadScope("codex", directory, directory);
    expect(first.banks).toEqual(["-bank", ".bank", "0bank", ":bank", "A", "Z", "_bank", "a", "z"]);
    config.principals.codex.additionalReadBanks.reverse();
    writeFileSync(path, JSON.stringify(config));
    const reordered = managedReadScope("codex", directory, directory);
    expect(reordered).toMatchObject({
      endpoint: first.endpoint,
      workspace: first.workspace,
      identity: first.identity,
      bankId: first.bankId,
      banks: first.banks,
    });
  });

  it("reloads replaced config and rejects removed authorization on the next managed call", () => {
    const path = setup();
    const directory = join(dirname(path), "approved");
    expect(managedReadScope("codex", directory, directory).bankId).toBe("A");
    expect(managedSettings("codex").retainSessions).toBeUndefined();
    const replacement = `${path}.new`;
    writeFileSync(
      replacement,
      JSON.stringify({
        routerUrl: url,
        principals: {
          codex: { additionalReadBanks: ["B"], tokenEnv: "TEST_CODEX_TOKEN", mapPathToBank: { [directory]: "B" } },
        },
      }),
    );
    renameSync(replacement, path);
    expect(managedReadScope("codex", directory, directory)).toMatchObject({ bankId: "B", banks: ["B"] });
    expect(managedSettings("codex").retainSessions).toBe(false);
    writeFileSync(path, JSON.stringify({ routerUrl: url, principals: {} }));
    expect(() => managedReadScope("codex", directory, directory)).toThrow(AccessDeniedError);
    expect(() => managedSettings("codex")).toThrow(AccessDeniedError);
  });

  it("binds distinct harness principals to distinct credentials", async () => {
    setup();
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
    for (const [harness, bank] of [
      ["codex", "A"],
      ["claude-code", "A"],
      ["opencode", "D"],
    ]) {
      const client = harnessTransport(harness);
      await client.request(client.bankUrl(bank, "/config"));
    }
    expect(send.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization"))).toEqual(
      ["codex", "claude", "open"].map((id) => `Bearer ${token(id)}`),
    );
  });
  it.each([undefined, "", "unknown", "__proto__", "constructor"])("denies missing/unknown identity %s", (harness) => {
    setup();
    expect(() => harnessTransport(harness)).toThrow(AccessDeniedError);
  });
  it("loads a writeBank-only principal without additional read banks", async () => {
    const path = setup();
    writeFileSync(
      path,
      JSON.stringify({
        routerUrl: url,
        principals: { codex: { writeBank: "A", tokenEnv: "TEST_CODEX_TOKEN" } },
      }),
    );
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
    const client = harnessTransport("codex");
    await client.request(client.bankUrl("A", "/config"));
    expect(new Headers(send.mock.calls[0][1]?.headers).get("authorization")).toBe(`Bearer ${token("codex")}`);
  });
  it("denies missing credentials, invalid secrets and missing managed config", () => {
    setup();
    vi.stubEnv("TEST_CODEX_TOKEN", "");
    expect(() => harnessTransport("codex")).toThrow(AccessDeniedError);
    vi.stubEnv("TEST_CODEX_TOKEN", "invalid");
    expect(() => harnessTransport("codex")).toThrow(AccessDeniedError);
    vi.stubEnv("HINDSIGHT_ROUTER_CONFIG", "");
    expect(() => harnessTransport("codex")).toThrow(AccessDeniedError);
  });
  it("accepts only explicitly mapped paths and assigned banks", () => {
    const configPath = setup();
    const approved = join(configPath, "..", "approved");
    vi.stubEnv("TEST_CODEX_TOKEN", "");
    expect(managedBank("codex", join(approved, "subdir"))).toBe("A");
    vi.stubEnv("TEST_CODEX_TOKEN", token("codex"));
    const outside = mkdtempSync(join(tmpdir(), "router-outside-"));
    dirs.push(outside);
    const escapedPath = join(approved, "escape");
    symlinkSync(outside, escapedPath);
    for (const path of [join(configPath, "..", "approved-other"), outside, escapedPath, ""])
      expect(() => managedBank("codex", path)).toThrow(AccessDeniedError);
    expect(managedSettings("codex")).toMatchObject({
      harness: "codex",
      autoUpdate: false,
      dynamicBankId: false,
      optInOnly: true,
      apiToken: undefined,
    });
  });
  it("disables writes and repository ingestion for read-only harnesses", () => {
    const path = setup();
    writeFileSync(
      path,
      JSON.stringify({
        routerUrl: url,
        principals: {
          reader: { additionalReadBanks: ["B"], tokenEnv: "TEST_CODEX_TOKEN" },
        },
      }),
    );
    expect(managedSettings("reader")).toMatchObject({
      retainSessions: false,
      autoSeed: false,
      codebaseSurvey: false,
      gitIngest: "none",
    });
    expect(() => managedBank("reader", "/approved")).toThrow(AccessDeniedError);
  });
  it("does not serialize credentials", () => {
    setup();
    expect(JSON.stringify(harnessTransport("codex"))).not.toContain(token("codex"));
    const resolver = new PrincipalCredentialResolver({
      principals: { codex: { ...access, token: token("codex") } },
    });
    const credentials = resolver.resolve("codex");
    expect(credentials.token).toBe(token("codex"));
    expect(JSON.stringify(credentials)).not.toContain(token("codex"));
  });
});

describe("bank isolation", () => {
  it("calculates the write plus read-only union with no wildcard", () => {
    expect(visibleBanks({ writeBank: "A", additionalReadBanks: ["A", "B", "B"] })).toEqual(["A", "B"]);
    expect(visibleBanks({ additionalReadBanks: ["B"] })).toEqual(["B"]);
    expect(visibleBanks({ additionalReadBanks: [] })).toEqual([]);
    expect(() => visibleBanks({ additionalReadBanks: ["*"] })).toThrow(AccessDeniedError);
  });
  it("intersects router bank visibility with configured IDs", async () => {
    const { client, send } = transport(
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          banks: [{ bank_id: "A" }, { bank_id: "B" }, { bank_id: "hidden" }],
        }),
      ),
    );
    expect(await (await client.request(`${url}/v1/default/banks`)).json()).toEqual({
      banks: [{ bank_id: "A" }, { bank_id: "B" }],
      total: 2,
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("rejects malformed bank-list responses", async () => {
    const { client } = transport(vi.fn<typeof fetch>().mockResolvedValue(Response.json({ banks: "invalid" })));
    await expect(client.request(`${url}/v1/default/banks`)).rejects.toThrow("memory request failed (502)");
  });
  it.each(["/config", "/reflect", "/memories/recall", "/pages/tree", ""])(
    "unassigned bank stays invisible for %s",
    async (suffix) => {
      const { client, send } = transport();
      for (const bank of ["exists-secret", "nonexistent"]) {
        await expect(
          client.request(`${url}/v1/default/banks/${bank}${suffix}`, {
            method: suffix.includes("reflect") || suffix.includes("recall") ? "POST" : "GET",
          }),
        ).rejects.toThrow("memory access denied");
      }
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each(["/memories", "/config", "/pages", "/import", ""])("only writeBank can mutate %s", async (suffix) => {
    const { client, send } = transport();
    await client.request(client.bankUrl("A", suffix), {
      method: "POST",
      body: "{}",
    });
    await expect(
      client.request(client.bankUrl("B", suffix), {
        method: "POST",
        body: "{}",
      }),
    ).rejects.toThrow(AccessDeniedError);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["/config", "/pages/tree", "/documents", "/operations/id", ""])(
    "permits assigned non-mutating operation %s",
    async (suffix) => {
      const { client } = transport();
      await expect(client.request(client.bankUrl("B", suffix))).resolves.toBeInstanceOf(Response);
    },
  );
  it.each([
    "https://other.test/v1/default/banks/A/config",
    `${url}/v1/default/banks/A/../hidden/config`,
    `${url}/v1/default/banks/A/%2e%2e/hidden/config`,
    `${url}/v1/default/banks/A%2fhidden/config`,
    `${url}/v1/default/banks/A%252fhidden/config`,
    `${url}/v1/default/banks/A/config#secret`,
  ])("rejects alternate or encoded destination", async (destination) => {
    const { client, send } = transport();
    await expect(client.request(destination)).rejects.toThrow(AccessDeniedError);
    expect(send).not.toHaveBeenCalled();
  });
  it("classifies read POSTs and denies unknown operations", () => {
    expect(classifyOperation("POST", "/reflect")).toBe("read");
    expect(classifyOperation("POST", "/memories/recall")).toBe("read");
    expect(() => classifyOperation("POST", "/unknown")).toThrow(AccessDeniedError);
    expect(() => requireBank({ additionalReadBanks: ["B"] }, "B", "write")).toThrow(AccessDeniedError);
  });
  it.each([401, 403])("fails closed on %s without error-body leakage", async (status) => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(token("test"), { status }));
    const { client } = transport(send);
    await expect(client.request(client.bankUrl("A"))).rejects.toThrow("memory access denied");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("keeps a denied token latched and recovers after token rotation", async () => {
    let activeToken = token("old");
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("denied", { status: 403 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const client = new RouterTransport({
      routerUrl: url,
      access,
      token: () => activeToken,
      fetch: send,
    });
    await expect(client.request(client.bankUrl("A"))).rejects.toThrow(AccessDeniedError);
    await expect(client.request(client.bankUrl("A"))).rejects.toThrow(AccessDeniedError);
    expect(send).toHaveBeenCalledTimes(1);
    activeToken = token("new");
    await expect(client.request(client.bankUrl("A"))).resolves.toBeInstanceOf(Response);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("strips error bodies, catches network errors and blocks redirect following", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const send = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error(token("test")))
      .mockResolvedValueOnce(new Response(token("test"), { status: 500 }));
    const { client } = transport(send);
    await expect(client.request(client.bankUrl("A"))).rejects.toThrow(RouterRequestError);
    await expect(client.request(client.bankUrl("A"))).rejects.toThrow("memory request failed (500)");
    expect(send.mock.calls[0][1]?.redirect).toBe("error");
    // The local log records the bounded error class only, never the message (URLs, tokens).
    expect(stderr).toHaveBeenCalledWith("memory request failed: Error\n");
    expect(stderr.mock.calls.flat().join(" ")).not.toContain(token("test"));
  });
});

describe("router response error codes", () => {
  const SECRET = "blocked secret content";
  const unsafe = (status = 502, body: unknown = { error: "hindsight_unsafe_response", message: SECRET }) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

  it("reads only the fixed code from a 502 body and hides the message", async () => {
    const { client } = transport(vi.fn<typeof fetch>().mockImplementation(async () => unsafe()));
    const error = await client.request(client.bankUrl("A", "/reflect"), { method: "POST", body: "{}" }).catch((e) => e);
    expect(error).toBeInstanceOf(RouterRequestError);
    expect(error).toMatchObject({ statusCode: 502, code: "hindsight_unsafe_response" });
    expect(error.message).toBe("memory request failed (502)");
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(client.hasCredentials()).toBe(true);
  });

  it.each([
    [413, "recall_query_too_large"],
    [413, "recall_max_tokens_exceeded"],
    [422, "suspicious_content"],
    [404, "unknown_writer"],
  ])("preserves the safe router response code %s %s", async (status, errorCode) => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ error: errorCode, message: SECRET }, { status }));
    const { client } = transport(send);
    const failure = await client
      .request(client.bankUrl("A", "/reflect"), { method: "POST", body: "{}" })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ statusCode: status, code: errorCode, routerFailure: { status, errorCode } });
    expect(JSON.stringify(failure)).not.toContain(SECRET);
  });

  it.each([
    ["an unknown identifier", unsafe(502, { error: "private_customer_identifier", message: SECRET })],
    ["a code of the wrong type", unsafe(502, { error: ["hindsight_unsafe_response"] })],
    ["a body that is not JSON", unsafe(502, "hindsight_unsafe_response")],
    ["a body that is not an object", unsafe(502, '"hindsight_unsafe_response"')],
    ["an oversized body", unsafe(502, { error: "hindsight_unsafe_response", message: "x".repeat(2048) })],
    ["an empty body", new Response(null, { status: 502 })],
    ["another status", unsafe(500)],
  ])("gives no code for %s", async (_name, response) => {
    const { client } = transport(vi.fn<typeof fetch>().mockResolvedValue(response));
    const error = await client.request(client.bankUrl("A", "/reflect"), { method: "POST", body: "{}" }).catch((e) => e);
    expect(error).toBeInstanceOf(RouterRequestError);
    expect(error.code).toBeUndefined();
    expect(error.statusCode).toBe(response.status);
  });

  it("does not wait for a stalled 502 body after the caller aborts", async () => {
    const caller = new AbortController();
    const reason = new Error("caller cancellation");
    const body = new ReadableStream<Uint8Array>({ pull: () => caller.abort(reason) });
    const { client } = transport(vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 502 })));
    await expect(client.request(client.bankUrl("A"), { signal: caller.signal })).rejects.toBe(reason);
  });

  it("reports a blocked reflect bank and returns the answer of the next bank", async () => {
    const send = vi.fn<typeof fetch>(async (input) =>
      String(input).includes("/banks/A/") ? unsafe() : Response.json({ text: `answer ${String(input).at(-9)}` }),
    );
    const { client } = transport(send);
    const result = await readAcrossBanks(client, "reflect", { query: "q" }, { timeoutMs: 100, maxTokens: 100 });
    expect(result).toEqual({
      results: [{ text: "answer B" }],
      partial: false,
      failedBanks: [],
      failures: [],
      blockedBanks: ["A"],
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(client.hasCredentials()).toBe(true);
  });

  it("reports blocked recall banks and returns the results of other banks", async () => {
    const send = vi.fn<typeof fetch>(async (input) =>
      String(input).includes("/banks/B/")
        ? Response.json({ results: [{ text: SECRET }], blocked: true })
        : Response.json({ results: [{ text: "kept", score: 1 }], blocked: "true" }),
    );
    const { client } = transport(send);
    const result = await readAcrossBanks(client, "recall", { query: "q" }, { timeoutMs: 100, maxTokens: 100 });
    expect(result).toEqual({
      results: [{ text: "kept", score: 1 }],
      partial: false,
      failedBanks: [],
      failures: [],
      blockedBanks: ["B"],
    });
  });
});

describe("multi-bank read execution", () => {
  it("merges and deduplicates only assigned banks", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json({ results: [{ text: "same", score: 1 }] }));
    const { client } = transport(send);
    const result = await readAcrossBanks(client, "recall", { query: "q" }, { timeoutMs: 100, maxTokens: 100 });
    expect(result.results).toEqual([{ text: "same", score: 1 }]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls.map(([url]) => url)).toEqual(
      ["A", "B", "C"].map((bank) => client.bankUrl(bank, "/memories/recall")),
    );
  });
  it("returns documented partial reads on transient failure", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ text: "retained" }))
      .mockResolvedValueOnce(Response.json({ text: "retained" }));
    const { client } = transport(send);
    expect(await readAcrossBanks(client, "reflect", { query: "q" }, { timeoutMs: 100, maxTokens: 100 })).toMatchObject({
      results: [{ text: "retained" }],
      partial: true,
      failedBanks: ["A"],
      failures: [{ bank: "A", reason: "unavailable" }],
    });
    expect(send).toHaveBeenCalledTimes(2);
  });
  // A router with one model slot cannot finish concurrent reflects (#510).
  it("reflects one bank at a time and stops at the first answer", async () => {
    let active = 0;
    let peak = 0;
    const send = vi.fn<typeof fetch>(async (input) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return Response.json({ text: String(input).includes("/banks/A/") ? "" : "read bank answer" });
    });
    const { client } = transport(send);
    expect(await readAcrossBanks(client, "reflect", { query: "q" }, { timeoutMs: 1000, maxTokens: 100 })).toEqual({
      results: [{ text: "read bank answer" }],
      partial: false,
      failedBanks: [],
      failures: [],
      blockedBanks: [],
    });
    expect(peak).toBe(1);
    expect(send.mock.calls.map(([target]) => target)).toEqual(
      ["A", "B"].map((bank) => client.bankUrl(bank, "/reflect")),
    );
  });
  it("asks the next bank when the router throttles a reflect", async () => {
    const send = vi.fn<typeof fetch>(async (input) =>
      String(input).includes("/banks/A/")
        ? Response.json({ error: "principal_throttled" }, { status: 429 })
        : Response.json({ text: "read bank answer" }),
    );
    const { client } = transport(send);
    expect(await readAcrossBanks(client, "reflect", { query: "q" }, { timeoutMs: 100, maxTokens: 100 })).toMatchObject({
      results: [{ text: "read bank answer" }],
      failedBanks: ["A"],
      failures: [{ bank: "A", reason: "rate-limited" }],
    });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("shares one reflect deadline across banks", async () => {
    const send = vi.fn<typeof fetch>(
      async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    );
    const { client } = transport(send);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const result = await readAcrossBanks(client, "reflect", { query: "q" }, { timeoutMs: 20, maxTokens: 100 }).finally(
      () => clock.mockRestore(),
    );
    expect(result).toEqual({
      results: [],
      partial: true,
      failedBanks: ["A", "B", "C"],
      failures: [
        { bank: "A", reason: "timeout" },
        { bank: "B", reason: "not asked" },
        { bank: "C", reason: "not asked" },
      ],
      blockedBanks: [],
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("stops reflect at a 401 before an answer and asks no further bank", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ text: "" }))
      .mockResolvedValueOnce(new Response("denied", { status: 401 }))
      .mockResolvedValueOnce(Response.json({ text: "must not escape" }));
    const { client } = transport(send);
    await expect(readAcrossBanks(client, "reflect", {}, { timeoutMs: 100, maxTokens: 100 })).rejects.toThrow(
      "reflect authorization denied for bank B",
    );
    expect(send).toHaveBeenCalledTimes(2);
    expect(client.hasCredentials()).toBe(false);
  });
  it.each([
    ["recall", 401],
    ["recall", 403],
  ] as const)("discards all %s successes when a read bank returns %s", async (operation, status) => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ text: "must not escape" }))
      .mockResolvedValueOnce(new Response("denied", { status }))
      .mockResolvedValueOnce(Response.json({ text: "also hidden" }));
    const { client } = transport(send);
    await expect(readAcrossBanks(client, operation, {}, { timeoutMs: 100, maxTokens: 100 })).rejects.toThrow(
      `${operation} authorization denied for bank B`,
    );
    expect(client.hasCredentials()).toBe(false);
  });
  // A principal may hold memory.recall without memory.reflect on an additional read bank.
  it("skips read banks with stalled reflect denial bodies and keeps the credential usable", async () => {
    const body = new ReadableStream<Uint8Array>();
    const send = vi.fn<typeof fetch>(async (input) => {
      const target = String(input);
      if (target.endsWith("/memories/recall")) return Response.json({ results: [] });
      if (target.includes("/banks/A/")) return Response.json({ text: "" });
      return target.includes("/banks/C/")
        ? Response.json({ text: "read bank memory" })
        : new Response(body, { status: 403, headers: { "content-type": "application/json" } });
    });
    const { client } = transport(send);
    expect(await readAcrossBanks(client, "reflect", { query: "q" }, { timeoutMs: 100, maxTokens: 100 })).toEqual({
      results: [{ text: "read bank memory" }],
      partial: true,
      failedBanks: ["B"],
      failures: [{ bank: "B", reason: "denied", routerFailure: { status: 403 } }],
      blockedBanks: [],
    });
    expect(client.hasCredentials()).toBe(true);
    const recall = await readAcrossBanks(client, "recall", { query: "q" }, { timeoutMs: 100, maxTokens: 100 });
    expect(recall.failedBanks).toEqual([]);
  });
  it("fails loudly and names reflect when the write bank denies reflect", async () => {
    const send = vi.fn<typeof fetch>(async (input) =>
      String(input).includes("/banks/A/")
        ? new Response("denied", { status: 403 })
        : Response.json({ text: "must not escape" }),
    );
    const { client } = transport(send);
    await expect(readAcrossBanks(client, "reflect", {}, { timeoutMs: 100, maxTokens: 100 })).rejects.toThrow(
      "reflect authorization denied for bank A",
    );
    expect(client.hasCredentials()).toBe(false);
  });
  it("fails when every bank of a read-only principal denies reflect", async () => {
    const send = vi.fn<typeof fetch>(async () => new Response("denied", { status: 403 }));
    const client = new RouterTransport({
      routerUrl: url,
      access: { additionalReadBanks: ["B", "C"] },
      token: () => token("test"),
      fetch: send,
    });
    await expect(readAcrossBanks(client, "reflect", {}, { timeoutMs: 100, maxTokens: 100 })).rejects.toThrow(
      "reflect authorization denied for bank B",
    );
    expect(send).toHaveBeenCalledTimes(2);
  });
});

it("rejects query/body bank overrides before transport and reports credential availability safely", async () => {
  const { client, send } = transport();
  expect(client.hasCredentials()).toBe(true);
  await expect(client.request(client.bankUrl("A", "/config?bankId=hidden"))).rejects.toThrow(AccessDeniedError);
  await expect(
    client.request(client.bankUrl("A", "/reflect"), {
      method: "POST",
      body: JSON.stringify({ bank_id: "hidden" }),
    }),
  ).rejects.toThrow(AccessDeniedError);
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(new Response("denied", { status: 401 }));
  await expect(client.request(client.bankUrl("A"))).rejects.toThrow(AccessDeniedError);
  expect(client.hasCredentials()).toBe(false);
});

it.each([
  ["8", 8000],
  ["999999999999999999999", 60000],
  ["0", 0],
  ["soon", 0],
  ["", 0],
  [null, 0],
])("bounds transport retry metadata %j to %i ms", (header, expected) => {
  expect(boundedRetryAfterMs(header)).toBe(expected);
});

it("accepts a future Retry-After date and ignores dates in the past", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    expect(boundedRetryAfterMs("Thu, 01 Jan 2026 00:00:08 GMT")).toBe(8000);
    expect(boundedRetryAfterMs("Wed, 31 Dec 2025 00:00:00 GMT")).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("carries bounded Retry-After through a typed transport error without response bodies", async () => {
  const { client } = transport(
    vi.fn<typeof fetch>().mockResolvedValue(
      new Response("PRIVATE BODY", {
        status: 429,
        headers: { "Retry-After": "8" },
      }),
    ),
  );
  await expect(client.request(client.bankUrl("A"))).rejects.toMatchObject({
    name: "RouterRequestError",
    statusCode: 429,
    retryAfterMs: 8000,
    message: "memory request failed (429)",
  });
});

it("propagates caller cancellation to every assigned-bank read", async () => {
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  const send = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const signal = init?.signal;
    if (!signal) throw new Error("missing read cancellation signal");
    signals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const { client } = transport(send);
  const pending = readAcrossBanks(
    client,
    "recall",
    { query: "q" },
    {
      timeoutMs: 15_000,
      maxTokens: 100,
      signal: controller.signal,
    },
  );
  expect(send).toHaveBeenCalledTimes(3);
  controller.abort();
  await expect(pending).resolves.toMatchObject({ results: [], partial: true, failedBanks: ["A", "B", "C"] });
  expect(signals.every((signal) => signal.aborted)).toBe(true);
});
