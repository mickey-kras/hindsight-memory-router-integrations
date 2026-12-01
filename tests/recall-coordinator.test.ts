import { describe, expect, it } from "vitest";

import type { RouterClient } from "../src/shared/authenticated-client-factory.js";
import {
  RecallAuthorizationError,
  RecallCoordinator,
  type RecallItem,
  withheldNotice,
} from "../src/shared/recall-coordinator.js";
import { recallItemText } from "../src/shared/recall-item.js";
import { BankScopeDeniedError, RouterRequestError, UNSAFE_RESPONSE_CODE } from "../src/shared/router-transport.js";

it("uses one item-text precedence for display, dedupe, and budgeting", () => {
  expect(recallItemText({ text: "text", content: "content" })).toBe("text");
  expect(recallItemText({ content: "content" })).toBe("content");
  expect(recallItemText({ id: "fallback" })).toBe('{"id":"fallback"}');
});

function fakeClient(
  perBank: Record<
    string,
    { results?: RecallItem[]; delayMs?: number } | { response: unknown } | { error: Error & { statusCode?: number } }
  >,
): RouterClient & {
  calls: Array<{ bank: string; options?: { maxTokens?: number } }>;
} {
  const calls: Array<{ bank: string; options?: { maxTokens?: number } }> = [];
  return {
    calls,
    async retain() {
      throw new Error("not used");
    },
    async recall(bank, _query, options) {
      calls.push({ bank, options });
      const behavior = perBank[bank];
      if (!behavior) {
        throw new Error(`unexpected bank ${bank}`);
      }
      if ("error" in behavior) {
        throw behavior.error;
      }
      if ("response" in behavior) {
        // Deliberately model untrusted JSON that violates the client declaration.
        return behavior.response as Awaited<ReturnType<RouterClient["recall"]>>;
      }
      if (behavior.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, behavior.delayMs));
      }
      return { results: behavior.results };
    },
  };
}

const httpError = (statusCode: number) => Object.assign(new Error(`http ${statusCode}`), { statusCode });

describe("RecallCoordinator", () => {
  it("fans out to all configured recall banks", async () => {
    const client = fakeClient({
      main: { results: [{ text: "a", score: 0.9 }] },
      dev: { results: [{ text: "b", score: 0.8 }] },
      creative: { results: [{ text: "c", score: 0.7 }] },
    });
    const coordinator = new RecallCoordinator();
    const result = await coordinator.recall(client, {
      query: "q",
      banks: ["main", "dev", "creative"],
      timeoutMs: 1000,
    });
    expect(client.calls.map((c) => c.bank)).toEqual(["main", "dev", "creative"]);
    expect(result.results.map((r) => r.text)).toEqual(["a", "b", "c"]);
    expect(result.partial).toBe(false);
  });

  it("splits the shared token budget deterministically across banks", async () => {
    const client = fakeClient({
      main: { results: [] },
      dev: { results: [] },
    });
    const coordinator = new RecallCoordinator();
    await coordinator.recall(client, {
      query: "q",
      banks: ["main", "dev"],
      timeoutMs: 1000,
      maxTokens: 100,
    });
    expect(client.calls[0].options?.maxTokens).toBe(50);
    expect(client.calls[1].options?.maxTokens).toBe(50);
  });

  it("deduplicates identical content across banks", async () => {
    const client = fakeClient({
      main: {
        results: [
          { text: "same memory", score: 0.9 },
          { text: "unique", score: 0.5 },
        ],
      },
      dev: { results: [{ text: "same memory", score: 0.95 }] },
    });
    const coordinator = new RecallCoordinator();
    const result = await coordinator.recall(client, {
      query: "q",
      banks: ["main", "dev"],
      timeoutMs: 1000,
    });
    expect(result.results).toHaveLength(2);
  });

  it("ranks deterministically: score desc, then bank asc, then content asc", async () => {
    const mk = () =>
      fakeClient({
        b_bank: {
          results: [
            { text: "x", score: 0.5 },
            { text: "y", score: 0.5 },
          ],
        },
        a_bank: { results: [{ text: "z", score: 0.5 }] },
      });
    const coordinator = new RecallCoordinator();
    const run = async () =>
      (
        await coordinator.recall(mk(), {
          query: "q",
          banks: ["b_bank", "a_bank"],
          timeoutMs: 1000,
        })
      ).results.map((r) => `${r.text}`);
    const first = await run();
    const second = await run();
    expect(first).toEqual(["z", "x", "y"]); // equal scores -> bank asc, then content asc
    expect(first).toEqual(second);
  });

  it("trims merged results to the shared context token budget", async () => {
    const long = "x".repeat(400); // ~100 tokens at 4 chars/token
    const client = fakeClient({
      main: {
        results: [
          { text: long, score: 0.9 },
          { text: long, score: 0.8 },
        ],
      },
      dev: { results: [{ text: long, score: 0.7 }] },
    });
    const coordinator = new RecallCoordinator();
    const result = await coordinator.recall(client, {
      query: "q",
      banks: ["main", "dev"],
      timeoutMs: 1000,
      maxTokens: 150,
    });
    expect(result.results).toHaveLength(1);
  });

  it("returns partial recall on non-authorization bank failure", async () => {
    const client = fakeClient({
      main: { results: [{ text: "ok", score: 0.9 }] },
      dev: { error: httpError(500) },
    });
    const coordinator = new RecallCoordinator();
    const result = await coordinator.recall(client, {
      query: "q",
      banks: ["main", "dev"],
      timeoutMs: 1000,
    });
    expect(result.partial).toBe(true);
    expect(result.failedBanks).toEqual(["dev"]);
    expect(result.results.map((r) => r.text)).toEqual(["ok"]);
  });

  it("does not mask programming errors as partial recall", async () => {
    const bug = new TypeError("cannot read property");
    await expect(
      new RecallCoordinator().recall(fakeClient({ main: { error: bug } }), {
        query: "q",
        banks: ["main"],
        timeoutMs: 100,
      }),
    ).rejects.toBe(bug);
  });

  it("fails closed on authorization denial from any bank (401)", async () => {
    const client = fakeClient({
      main: { results: [{ text: "ok", score: 0.9 }] },
      dev: { error: httpError(401) },
    });
    const coordinator = new RecallCoordinator();
    await expect(
      coordinator.recall(client, {
        query: "q",
        banks: ["main", "dev"],
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(RecallAuthorizationError);
  });

  it("fails closed on authorization denial (403)", async () => {
    const client = fakeClient({
      main: { error: httpError(403) },
      dev: { results: [{ text: "ok", score: 0.9 }] },
    });
    const coordinator = new RecallCoordinator();
    await expect(
      coordinator.recall(client, {
        query: "q",
        banks: ["main", "dev"],
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(RecallAuthorizationError);
  });

  it("skips banks with a bank-scoped denial and names the operation when all are denied", async () => {
    const coordinator = new RecallCoordinator();
    const partial = await coordinator.recall(
      fakeClient({ main: { results: [{ text: "ok", score: 1 }] }, dev: { error: new BankScopeDeniedError() } }),
      { query: "q", banks: ["main", "dev"], timeoutMs: 1000, operation: "reflect" },
    );
    expect(partial).toEqual({
      results: [{ text: "ok", score: 1 }],
      partial: true,
      failedBanks: ["dev"],
      failures: [{ bank: "dev", reason: "denied" }],
      blockedBanks: [],
    });
    const denied = coordinator.recall(
      fakeClient({ main: { error: new BankScopeDeniedError() }, dev: { error: new BankScopeDeniedError() } }),
      { query: "q", banks: ["main", "dev"], timeoutMs: 1000, operation: "reflect" },
    );
    await expect(denied).rejects.toMatchObject({
      name: "RecallAuthorizationError",
      operation: "reflect",
      message: "reflect authorization denied for bank main",
    });
  });

  it("enforces the shared timeout across banks", async () => {
    const client = fakeClient({
      main: { results: [{ text: "fast", score: 0.9 }] },
      dev: { results: [{ text: "slow", score: 0.8 }], delayMs: 500 },
    });
    const coordinator = new RecallCoordinator();
    const result = await coordinator.recall(client, {
      query: "q",
      banks: ["main", "dev"],
      timeoutMs: 100,
    });
    expect(result.partial).toBe(true);
    expect(result.failedBanks).toEqual(["dev"]);
    expect(result.results.map((r) => r.text)).toEqual(["fast"]);
  });

  it("aborts timed-out bank requests", async () => {
    let signal: AbortSignal | undefined;
    const client: RouterClient = {
      async retain() {},
      async recall(_bank, _query, options) {
        signal = options?.signal;
        await new Promise((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(signal?.reason), {
            once: true,
          }),
        );
        return { results: [] };
      },
    };
    const result = await new RecallCoordinator().recall(client, {
      query: "q",
      banks: ["main"],
      timeoutMs: 10,
    });
    expect(result.failedBanks).toEqual(["main"]);
    expect(signal?.aborted).toBe(true);
  });

  it("returns empty result for an agent with no recall banks", async () => {
    const client = fakeClient({});
    const coordinator = new RecallCoordinator();
    const result = await coordinator.recall(client, {
      query: "q",
      banks: [],
      timeoutMs: 1000,
    });
    expect(result).toEqual({ results: [], partial: false, failedBanks: [], failures: [], blockedBanks: [] });
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects invalid timeout %s", async (timeoutMs) => {
    await expect(
      new RecallCoordinator().recall(fakeClient({ main: { results: [] } }), {
        query: "q",
        banks: ["main"],
        timeoutMs,
      }),
    ).rejects.toThrow("recall timeout must be a positive integer");
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects invalid token budget %s", async (maxTokens) => {
    await expect(
      new RecallCoordinator().recall(fakeClient({ main: { results: [] } }), {
        query: "q",
        banks: ["main"],
        timeoutMs: 100,
        maxTokens,
      }),
    ).rejects.toThrow("recall token budget must be a positive integer");
  });

  it("fails closed on non-retryable read errors", async () => {
    await expect(
      new RecallCoordinator().recall(fakeClient({ main: { error: httpError(400) } }), {
        query: "q",
        banks: ["main"],
        timeoutMs: 100,
      }),
    ).rejects.toThrow("http 400");
  });

  it("orders unscored and structured results deterministically", async () => {
    const result = await new RecallCoordinator().recall(
      fakeClient({
        main: {
          results: [{ id: "b" }, { id: "a" }, { text: "same" }, { content: "same" }],
        },
      }),
      { query: "q", banks: ["main"], timeoutMs: 100 },
    );
    expect(result.results).toEqual([{ text: "same" }, { id: "a" }, { id: "b" }]);
  });

  it.each([
    [408, "timeout"],
    [429, "rate-limited"],
  ] as const)("returns partial recall for HTTP %i", async (statusCode, reason) => {
    const result = await new RecallCoordinator().recall(fakeClient({ main: { error: httpError(statusCode) } }), {
      query: "q",
      banks: ["main"],
      timeoutMs: 1000,
    });
    expect(result).toEqual({
      results: [],
      partial: true,
      failedBanks: ["main"],
      failures: [{ bank: "main", reason }],
      blockedBanks: [],
    });
  });

  it("handles missing result arrays", async () => {
    const result = await new RecallCoordinator().recall(fakeClient({ main: {} }), {
      query: "q",
      banks: ["main"],
      timeoutMs: 1000,
    });
    expect(result).toEqual({ results: [], partial: false, failedBanks: [], failures: [], blockedBanks: [] });
  });

  it.each([
    { name: "object-valued results", response: { results: { text: "private payload" } } },
    { name: "null collection", response: { results: null } },
    { name: "string collection", response: { results: "private payload" } },
    { name: "null entry", response: { results: [{ text: "discard whole bank" }, null] } },
    { name: "string entry", response: { results: ["private payload"] } },
    { name: "number entry", response: { results: [42] } },
    { name: "boolean entry", response: { results: [true] } },
    { name: "array entry", response: { results: [[{ text: "private payload" }]] } },
    { name: "null response", response: null },
    { name: "array response", response: [] },
    { name: "string response", response: "private payload" },
  ])("isolates $name as a sanitized failed bank", async ({ response }) => {
    const result = await new RecallCoordinator().recall(
      fakeClient({ healthy: { results: [{ text: "ok", score: 1 }] }, malformed: { response } }),
      { query: "q", banks: ["malformed", "healthy"], timeoutMs: 1000, maxTokens: 100 },
    );
    expect(result).toEqual({
      results: [{ text: "ok", score: 1 }],
      partial: true,
      failedBanks: ["malformed"],
      failures: [{ bank: "malformed", reason: "unavailable" }],
      blockedBanks: [],
    });
  });

  it.each([401, 403])("still fails closed on HTTP %i alongside a malformed bank", async (statusCode) => {
    const client = fakeClient({
      malformed: { response: { results: [null] } },
      healthy: { results: [{ text: "private memory" }] },
      denied: { error: httpError(statusCode) },
    });
    await expect(
      new RecallCoordinator().recall(client, {
        query: "q",
        banks: ["malformed", "healthy", "denied"],
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(RecallAuthorizationError);
  });

  it("preserves structured results and nullable metadata while isolating malformed banks", async () => {
    const structured: RecallItem = { id: "structured", metadata: { tags: ["a"] }, document_id: null, score: 1 };
    const client = fakeClient({
      malformed: { response: { results: {} } },
      healthy: { results: [{ id: "lower", score: 0.5 }, structured] },
    });
    const request = { query: "q", banks: ["malformed", "healthy"], timeoutMs: 1000 };
    const coordinator = new RecallCoordinator();
    expect(await coordinator.recall(client, request)).toEqual({
      results: [structured, { id: "lower", score: 0.5 }],
      partial: true,
      failedBanks: ["malformed"],
      failures: [{ bank: "malformed", reason: "unavailable" }],
      blockedBanks: [],
    });
    const tokens = Math.ceil(JSON.stringify({ results: [structured] }, null, 2).length / 4);
    expect((await coordinator.recall(client, { ...request, maxTokens: tokens })).results).toEqual([structured]);
  });
});

it("keeps case-sensitive content distinct and ranks the best exact duplicate before trimming", async () => {
  const coordinator = new RecallCoordinator();
  const client = fakeClient({
    first: {
      results: [
        { text: "Export API_KEY", score: 0.1 },
        { text: "unrelated", score: 0.5 },
      ],
    },
    second: {
      results: [
        { text: "Export API_KEY", score: 0.9 },
        { text: "Export api_key", score: 0.8 },
      ],
    },
  });
  const request = { query: "q", banks: ["first", "second"], timeoutMs: 1000 };
  expect((await coordinator.recall(client, request)).results).toEqual([
    { text: "Export API_KEY", score: 0.9 },
    { text: "Export api_key", score: 0.8 },
    { text: "unrelated", score: 0.5 },
  ]);
  expect((await coordinator.recall(client, { ...request, maxTokens: 25 })).results).toEqual([
    { text: "Export API_KEY", score: 0.9 },
  ]);
});

it.each(["document_id", "type", "unused_metadata"])(
  "budgets emitted %s metadata before including a recall result",
  async (field) => {
    const result = await new RecallCoordinator().recall(
      fakeClient({
        main: {
          results: [
            { text: "test", [field]: "x".repeat(40_000), score: 1 },
            { text: "safe", score: 0.5 },
          ],
        },
      }),
      { query: "q", banks: ["main"], timeoutMs: 1000, maxTokens: 100 },
    );
    expect(result.results).toEqual([{ text: "safe", score: 0.5 }]);
  },
);

describe("blocked recall responses", () => {
  const request = { query: "q", timeoutMs: 1000 };
  const SECRET = "blocked secret content";

  it("reports a single blocked bank and never returns its content", async () => {
    const result = await new RecallCoordinator().recall(
      fakeClient({ main: { response: { results: [{ text: SECRET }], blocked: true } } }),
      { ...request, banks: ["main"] },
    );
    expect(result).toEqual({ results: [], partial: false, failedBanks: [], failures: [], blockedBanks: ["main"] });
  });

  it("returns the results of other banks when one bank is blocked", async () => {
    const result = await new RecallCoordinator().recall(
      fakeClient({
        main: { results: [{ text: "a", score: 0.9 }] },
        dev: { response: { results: [], blocked: true } },
        creative: { results: [{ text: "c", score: 0.7 }] },
      }),
      { ...request, banks: ["main", "dev", "creative"] },
    );
    expect(result).toEqual({
      results: [
        { text: "a", score: 0.9 },
        { text: "c", score: 0.7 },
      ],
      partial: false,
      failedBanks: [],
      failures: [],
      blockedBanks: ["dev"],
    });
  });

  it("reports blocked banks apart from failed banks", async () => {
    const result = await new RecallCoordinator().recall(
      fakeClient({
        main: { response: { results: [], blocked: true, partial: true, failed_banks: 1 } },
        dev: { error: httpError(503) },
      }),
      { ...request, banks: ["main", "dev"] },
    );
    expect(result).toEqual({
      results: [],
      partial: true,
      failedBanks: ["dev"],
      failures: [{ bank: "dev", reason: "unavailable" }],
      blockedBanks: ["main"],
    });
  });

  it.each(["true", 1, 0, null, false, {}, [true]])("ignores a blocked value of the wrong type: %j", async (blocked) => {
    const result = await new RecallCoordinator().recall(
      fakeClient({ main: { response: { results: [{ text: "kept" }], blocked } } }),
      { ...request, banks: ["main"] },
    );
    expect(result).toEqual({
      results: [{ text: "kept" }],
      partial: false,
      failedBanks: [],
      failures: [],
      blockedBanks: [],
    });
  });

  it("maps a 502 unsafe-response rejection to a blocked bank and a plain 502 to a failed bank", async () => {
    const result = await new RecallCoordinator().recall(
      fakeClient({
        main: { results: [{ text: "answer" }] },
        dev: { error: new RouterRequestError(502, 0, UNSAFE_RESPONSE_CODE) },
        creative: { error: new RouterRequestError(502) },
      }),
      { ...request, banks: ["main", "dev", "creative"], operation: "reflect" },
    );
    expect(result).toEqual({
      results: [{ text: "answer" }],
      partial: true,
      failedBanks: ["creative"],
      failures: [{ bank: "creative", reason: "unavailable" }],
      blockedBanks: ["dev"],
    });
  });

  it("names the operation and the banks in the notice", () => {
    expect(withheldNotice("recall", ["dev"])).toBe(
      "Memory from bank dev was withheld by the router's content policy. This is not an empty result.",
    );
    expect(withheldNotice("recall", ["dev", "main"])).toBe(
      "Memory from banks dev, main was withheld by the router's content policy. This is not an empty result.",
    );
    expect(withheldNotice("reflect", ["dev"])).toBe(
      "Reflect answer from bank dev was withheld by the router's content policy. This is not an empty answer.",
    );
  });
});
