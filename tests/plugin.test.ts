import * as fs from "node:fs";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createKnowledgeTools, TOOL_NAMES } from "@vectorize-io/hindsight-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin, { buildRoutingStack, PLUGIN_ID, type RoutingStack, registerWithStack } from "../src/plugin.js";
import { AuthenticatedClientFactory, type RouterClient } from "../src/shared/authenticated-client-factory.js";
import { PrincipalCredentialResolver } from "../src/shared/principal-credential-resolver.js";
import { RecallAuthorizationError, RecallCoordinator } from "../src/shared/recall-coordinator.js";
import {
  RetainAuthorizationError,
  RetainCoordinator,
  RetainQueueCapacityError,
} from "../src/shared/retain-coordinator.js";
import type {
  MoltbotPluginAPI,
  PluginHookAgentContext,
  PluginHookEvent,
  PluginToolContext,
} from "../src/upstream/src/types.js";
import { required } from "./helpers/required.js";

vi.mock("node:fs", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:fs")>()) }));
vi.mock("node:os", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:os")>()) }));

const TOKEN_MAIN = `mr_main-key_${"a".repeat(64)}`;
const TOKEN_BACKEND = `mr_backend-key_${"b".repeat(64)}`;

const BLOCKED_SECRET = "blocked secret content";

function pluginConfig(queueDir: string) {
  return {
    routerUrl: "https://router.example.test",
    agents: {
      main: {
        token: TOKEN_MAIN,
        writeBank: "main",
        additionalReadBanks: ["main", "dev"],
      },
      backend: {
        token: TOKEN_BACKEND,
        writeBank: "dev",
        additionalReadBanks: ["dev", "dev-best-practices"],
      },
    },
    queueDir,
    enableKnowledgeTools: true,
  };
}

interface FakeApi extends MoltbotPluginAPI {
  logger: {
    info: ReturnType<typeof vi.fn<(msg: string) => void>>;
    warn: ReturnType<typeof vi.fn<(msg: string) => void>>;
    error: ReturnType<typeof vi.fn<(msg: string) => void>>;
  };
  handlers: Map<string, (event: PluginHookEvent, ctx?: PluginHookAgentContext) => unknown>;
  services: Array<{
    id: string;
    start(): Promise<void>;
    stop(): Promise<void>;
  }>;
  toolFactories: Array<{
    factory: (ctx: PluginToolContext) => unknown;
    opts?: { names?: string[] };
  }>;
  on(event: string, handler: (event: PluginHookEvent, ctx?: PluginHookAgentContext) => unknown): void;
  hook(event: string): (event: PluginHookEvent, ctx?: PluginHookAgentContext) => unknown;
  registerService(service: { id: string; start(): Promise<void>; stop(): Promise<void> }): void;
  registerTool(factory: (ctx: PluginToolContext) => unknown, opts?: { names?: string[] }): void;
}

function makeApi(queueDir: string): FakeApi {
  const api: FakeApi = {
    config: {
      plugins: { entries: { [PLUGIN_ID]: { config: pluginConfig(queueDir) } } },
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    handlers: new Map(),
    services: [],
    toolFactories: [],
    on(event, handler) {
      this.handlers.set(event, handler);
    },
    hook(event) {
      return required(this.handlers.get(event), `${event} handler`);
    },
    registerService(service) {
      this.services.push(service);
    },
    registerTool(factory, opts) {
      this.toolFactories.push({ factory, opts });
    },
  };
  return api;
}

function auditRecords(api: FakeApi): Array<Record<string, unknown>> {
  return api.logger.info.mock.calls
    .map(([line]) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    })
    .filter((record): record is Record<string, unknown> => typeof record?.op === "string");
}

function instrumentedStack(
  queueDir: string,
  sink: {
    constructed: Array<{ apiKey: string; agentHeader: string }>;
    recalls: Array<{ bank: string; query: string }>;
    retains: Array<{ bank: string; content: string }>;
    recallResults?: Record<string, Array<{ text?: string; content?: string; type?: string; score: number }>>;
    blockedBanks?: string[];
  },
): RoutingStack {
  const config = pluginConfig(queueDir);
  const credentials = new PrincipalCredentialResolver({
    ...config,
    principals: config.agents,
  });
  const clients = new AuthenticatedClientFactory({
    routerUrl: config.routerUrl,
    userAgent: "test/0",
    construct: (options) => {
      sink.constructed.push({
        apiKey: options.apiKey,
        agentHeader: options.headers["x-memory-router-agent"],
      });
      const client: RouterClient = {
        async retain(bank, content) {
          sink.retains.push({ bank, content });
          return {};
        },
        async recall(bank, query) {
          sink.recalls.push({ bank, query });
          // The router sends an empty list with the flag. The results here prove that the client drops them.
          if (sink.blockedBanks?.includes(bank)) return { results: [{ text: BLOCKED_SECRET }], blocked: true };
          return { results: sink.recallResults?.[bank] ?? [] };
        },
      };
      return client;
    },
  });
  const logger = { warn: () => {}, error: () => {} };
  return {
    config,
    credentials,
    clients,
    recall: new RecallCoordinator(),
    retain: new RetainCoordinator({
      credentials,
      clients,
      queueDir,
      logger,
    }),
  };
}

describe("plugin wiring", () => {
  it("logs an explicit capacity failure when auto-retain cannot be queued", async () => {
    const api = makeApi(queueDir);
    const stack = instrumentedStack(queueDir, { constructed: [], recalls: [], retains: [] });
    vi.spyOn(stack.retain, "retain").mockRejectedValue(new RetainQueueCapacityError("items"));
    registerWithStack(api, stack);
    await api.handlers.get("agent_end")?.(
      { messages: [{ role: "user", content: "remember this" }] },
      {
        agentId: "main",
        sessionKey: "normal:capacity",
      },
    );
    expect(api.logger.error).toHaveBeenCalledWith(
      "retain failed: retain queue items capacity exceeded; retain was not queued",
    );
  });

  it("enforces configured aggregate queue limits through the OpenClaw stack", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 429 }));
    try {
      const stack = buildRoutingStack(
        { ...pluginConfig(queueDir), retainQueueMaxItems: 1, retainQueueMaxBytes: 2000 },
        {
          warn: vi.fn(),
          error: vi.fn(),
        },
      );
      await stack.retain.retain("main", { content: "accepted" });
      await expect(stack.retain.retain("backend", { content: "overflow" })).rejects.toMatchObject({
        name: "RetainQueueCapacityError",
        limit: "items",
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("accepts zero queue age but expires outage writes before a later replay", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 429 }));
    const stack = buildRoutingStack(
      { ...pluginConfig(queueDir), retainQueueMaxAgeMs: 0 },
      { warn: vi.fn(), error: vi.fn() },
    );
    expect(await stack.retain.retain("main", { content: "queued before cleanup" })).toMatchObject({ queued: true });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    await stack.retain.flushQueues();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(existsSync(join(queueDir, "hindsight-retain-queue.main.jsonl"))).toBe(false);
  });

  it("rejects the unsupported principals alias and invalid numeric limits", () => {
    const config = pluginConfig(queueDir);
    const logger = { warn: vi.fn(), error: vi.fn() };
    expect(() => buildRoutingStack({ ...config, principals: config.agents }, logger)).toThrow(
      "principals is unsupported in OpenClaw; configure agents",
    );
    expect(() => buildRoutingStack({ ...config, agents: undefined, principals: config.agents }, logger)).toThrow(
      "principals is unsupported in OpenClaw; configure agents",
    );
    expect(() => buildRoutingStack({ ...config, recallTimeoutMs: 0 }, logger)).toThrow(
      "recallTimeoutMs must be a positive integer",
    );
    expect(() => buildRoutingStack({ ...config, retainQueueMaxAgeMs: -2 }, logger)).toThrow(
      "retainQueueMaxAgeMs must be -1 or a non-negative integer",
    );
  });
  let queueDir: string;
  beforeEach(() => {
    queueDir = mkdtempSync(join(tmpdir(), "plugin-test-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(queueDir, { recursive: true, force: true });
  });

  it("creates a private default queue on first install and replays the first outage write", async () => {
    vi.spyOn(os, "homedir").mockReturnValue(queueDir);
    const config = { ...pluginConfig(queueDir), queueDir: undefined };
    const logger = { warn: vi.fn(), error: vi.fn() };
    const stack = buildRoutingStack(config, logger);
    const client = stack.clients.forAgent(stack.credentials.resolve("main"));
    vi.spyOn(client, "retain").mockRejectedValue(Object.assign(new Error("unavailable"), { statusCode: 503 }));

    await expect(stack.retain.retain("main", { content: "first transcript" })).resolves.toEqual({
      queued: true,
      bank: "main",
    });

    const dataDir = join(queueDir, ".openclaw", "data");
    const defaultQueueDir = join(dataDir, "hindsight-retain-queue");
    const queueFile = join(defaultQueueDir, "hindsight-retain-queue.main.jsonl");
    expect(JSON.parse(readFileSync(queueFile, "utf8")).content).toBe("first transcript");
    if (process.platform !== "win32") {
      for (const directory of [join(queueDir, ".openclaw"), dataDir, defaultQueueDir]) {
        expect(statSync(directory).mode & 0o777).toBe(0o700);
      }
      expect(statSync(queueFile).mode & 0o777).toBe(0o600);
    }

    const restarted = buildRoutingStack(config, logger);
    const replayClient = restarted.clients.forAgent(restarted.credentials.resolve("main"));
    const replay = vi.spyOn(replayClient, "retain").mockResolvedValue({});
    await restarted.retain.flushQueues();
    expect(replay).toHaveBeenCalledWith("main", "first transcript", expect.any(Object));
    expect(existsSync(queueFile)).toBe(false);
  });

  it("fails plugin startup when the queue directory cannot be created", () => {
    const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
    vi.spyOn(fs, "mkdirSync").mockImplementation(() => {
      throw denied;
    });
    const api = makeApi(join(queueDir, "unwritable", "queue"));

    expect(() => plugin(api)).toThrow(denied);
    expect(api.logger.error).toHaveBeenCalledWith(expect.stringContaining("plugin disabled:"));
    expect(api.handlers.size).toBe(0);
    expect(api.services).toHaveLength(0);
  });

  it("registers hooks, service, and knowledge tools", () => {
    const api = makeApi(queueDir);
    plugin(api);
    expect(api.handlers.has("before_prompt_build")).toBe(true);
    expect(api.handlers.has("agent_end")).toBe(true);
    expect(api.handlers.has("session_end")).toBe(true);
    expect(api.services[0]?.id).toBe(PLUGIN_ID);
    expect(api.toolFactories).toHaveLength(1);
  });

  it("auto-recall selects credentials and banks from trusted ctx.agentId", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
      recallResults: {
        main: [{ text: "main memory", score: 0.9 }],
        dev: [{ text: "dev memory", score: 0.8 }],
      },
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));

    const result = (await api.hook("before_prompt_build")(
      { prompt: "what do you remember?" },
      { agentId: "main" },
    )) as { prependContext?: string };

    expect(sink.constructed).toEqual([{ apiKey: TOKEN_MAIN, agentHeader: "main" }]);
    expect(sink.recalls.map((r) => r.bank)).toEqual(["main", "dev"]);
    expect(result.prependContext).toContain("<hindsight_memories>");
    expect(result.prependContext).toContain("main memory");
    expect(result.prependContext).toContain("dev memory");
    expect(auditRecords(api)).toEqual([
      expect.objectContaining({ principal: "main", op: "recall", outcome: "success", bankId: "main,dev" }),
    ]);
    expect(JSON.stringify(auditRecords(api))).not.toContain("what do you remember?");
  });

  it("a throwing audit sink never breaks recall or retain hooks", async () => {
    const api = makeApi(queueDir);
    api.logger.info.mockImplementation((msg: string) => {
      if (msg.includes('"op"')) {
        throw new Error("sink down");
      }
    });
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
      recallResults: {
        main: [{ text: "main memory", score: 0.9 }],
      },
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));

    const result = (await api.hook("before_prompt_build")(
      { prompt: "what do you remember?" },
      { agentId: "main" },
    )) as { prependContext?: string };
    expect(result.prependContext).toContain("main memory");

    await api.hook("agent_end")(
      { messages: [{ role: "user", content: "remember this" }] },
      { agentId: "main", sessionKey: "agent:main:main" },
    );
    expect(sink.retains).toHaveLength(1);
  });

  it("auto-retain routes to the agent's default write bank", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));

    await api.hook("agent_end")(
      {
        context: {
          sessionEntry: {
            messages: [{ role: "user", content: "remember this" }],
          },
        },
      },
      { agentId: "backend", sessionKey: "agent:backend:telegram:dm:1" },
    );

    expect(sink.constructed).toEqual([{ apiKey: TOKEN_BACKEND, agentHeader: "backend" }]);
    expect(sink.retains).toHaveLength(1);
    expect(sink.retains[0].bank).toBe("dev");
    expect(sink.retains[0].content).toContain("remember this");
  });

  it("normalizes structured messages and does not retain the same turn twice", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    const event = {
      messages: [
        { role: "user", content: [{ type: "text", text: "remember this" }] },
        { role: "assistant", content: [{ type: "text", text: "saved" }] },
      ],
    };
    const ctx = { agentId: "main", sessionKey: "agent:main:main" };
    await api.hook("agent_end")(event, ctx);
    await api.hook("session_end")(event, ctx);
    expect(sink.retains).toHaveLength(1);
    expect(sink.retains[0].content).not.toContain("[object Object]");
    expect(JSON.parse(sink.retains[0].content)).toEqual([
      { role: "user", content: "remember this" },
      { role: "assistant", content: "saved" },
    ]);
    await api.hook("agent_end")(event, ctx);
    expect(sink.retains).toHaveLength(2);
  });

  function retainIdentityFixture() {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    const stack = instrumentedStack(queueDir, sink);
    stack.credentials = new PrincipalCredentialResolver({
      principals: {
        main: { token: TOKEN_MAIN, writeBank: "main" },
        backend: { token: TOKEN_BACKEND, writeBank: "main" },
        a: { token: TOKEN_MAIN, writeBank: "main" },
        "a:b": { token: TOKEN_BACKEND, writeBank: "main" },
      },
    });
    stack.retain = new RetainCoordinator({
      credentials: stack.credentials,
      clients: stack.clients,
      queueDir,
      logger: api.logger,
    });
    const retain = vi.spyOn(stack.retain, "retain");
    registerWithStack(api, stack);
    const handler = api.handlers.get("agent_end");
    const sessionEnd = api.handlers.get("session_end");
    if (!handler || !sessionEnd) throw new Error("retain hooks not registered");
    return {
      api,
      retain,
      sink,
      event: { messages: [{ role: "user", content: "remember this exact turn" }] },
      handler,
      sessionEnd,
    };
  }

  function deferredRetain() {
    let resolve!: (value: { queued: boolean; bank: string }) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<{ queued: boolean; bank: string }>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  it.each(["agent_end", "session_end"])(
    "coalesces overlapping identical hooks starting with %s and preserves fresh documents after teardown",
    async (firstHook) => {
      const { handler, sessionEnd, event, retain } = retainIdentityFixture();
      const deferred = deferredRetain();
      retain.mockReturnValueOnce(deferred.promise);
      const context = { agentId: "main", sessionKey: "overlap" };
      const first = (firstHook === "agent_end" ? handler : sessionEnd)(event, context);
      const ending = sessionEnd(event, context);
      const duplicate = handler(event, context);
      await Promise.resolve();
      expect(retain).toHaveBeenCalledTimes(1);

      deferred.resolve({ queued: false, bank: "main" });
      await Promise.all([first, ending, duplicate]);
      await handler(event, context);
      expect(retain).toHaveBeenCalledTimes(2);
      expect(retain.mock.calls[0][1].documentId).not.toBe(retain.mock.calls[1][1].documentId);
    },
  );

  it.each([
    [new Error("secret-bearing failure"), "operation_failed", "retain failed: memory operation failed"],
    [new RetainAuthorizationError("main"), "access_denied", "retain denied: retain authorization denied for bank main"],
  ])("reports a shared retain failure once: %s", async (error, errorClass, message) => {
    const { api, handler, sessionEnd, event, retain } = retainIdentityFixture();
    const deferred = deferredRetain();
    retain.mockReturnValueOnce(deferred.promise);
    const context = { agentId: "main", sessionKey: "shared-failure" };
    const first = handler(event, context);
    const duplicate = handler(event, context);
    const ending = sessionEnd(event, context);
    await Promise.resolve();
    expect(retain).toHaveBeenCalledTimes(1);
    deferred.reject(error);
    await Promise.all([first, duplicate, ending]);
    expect(auditRecords(api)).toEqual([
      expect.objectContaining({ principal: "main", op: "retain", outcome: "failure", errorClass }),
    ]);
    expect(api.logger.error).toHaveBeenCalledExactlyOnceWith(message);
    await handler(event, context);
    expect(retain).toHaveBeenCalledTimes(2);
  });

  it("retries a failed overlapping transcript without requiring session teardown", async () => {
    const { handler, event, retain } = retainIdentityFixture();
    const deferred = deferredRetain();
    retain.mockReturnValueOnce(deferred.promise);
    const context = { agentId: "main", sessionKey: "retry" };
    const first = handler(event, context);
    const duplicate = handler(event, context);
    await Promise.resolve();
    expect(retain).toHaveBeenCalledTimes(1);
    deferred.reject(new Error("failed retain"));
    await Promise.all([first, duplicate]);
    await handler(event, context);
    await handler(event, context);
    expect(retain).toHaveBeenCalledTimes(2);
  });

  it("delivers changed content independently and defers teardown until every active retain settles", async () => {
    const { handler, sessionEnd, event, retain } = retainIdentityFixture();
    const firstRetain = deferredRetain();
    const changedRetain = deferredRetain();
    retain.mockReturnValueOnce(firstRetain.promise).mockReturnValueOnce(changedRetain.promise);
    const context = { agentId: "main", sessionKey: "changed" };
    const changed = { messages: [...event.messages, { role: "assistant", content: "a new answer" }] };
    const first = handler(event, context);
    const update = handler(changed, context);
    const ending = sessionEnd(changed, context);
    await Promise.resolve();
    expect(retain).toHaveBeenCalledTimes(2);

    // The changed transcript completes while the original is still unresolved.
    changedRetain.resolve({ queued: true, bank: "main" });
    await Promise.all([update, ending]);
    const lateDuplicate = handler(event, context);
    await Promise.resolve();
    expect(retain).toHaveBeenCalledTimes(2);
    firstRetain.resolve({ queued: false, bank: "main" });
    await Promise.all([first, lateDuplicate]);
    expect(retain.mock.calls.map(([, request]) => JSON.parse(request.content))).toEqual([
      event.messages,
      changed.messages,
    ]);
    await handler(changed, context);
    expect(retain).toHaveBeenCalledTimes(3);
    expect(new Set(retain.mock.calls.map(([, request]) => request.documentId)).size).toBe(3);
  });

  it("does not let a late older retain rearm the newest completed transcript", async () => {
    const { handler, event, retain } = retainIdentityFixture();
    const deferred = deferredRetain();
    retain.mockReturnValueOnce(deferred.promise);
    const context = { agentId: "main", sessionKey: "completion-order" };
    const changed = { messages: [{ role: "user", content: "different turn" }] };
    const first = handler(event, context);
    await handler(changed, context);
    deferred.resolve({ queued: false, bank: "main" });
    await first;
    await handler(changed, context);
    expect(retain).toHaveBeenCalledTimes(2);
  });

  it("retries failed coalesced work without blocking changed content", async () => {
    const { handler, sessionEnd, event, retain } = retainIdentityFixture();
    const deferred = deferredRetain();
    retain.mockReturnValueOnce(deferred.promise);
    const context = { agentId: "main", sessionKey: "failed" };
    const changed = { messages: [{ role: "user", content: "different turn" }] };
    const first = handler(event, context);
    const duplicate = sessionEnd(event, context);
    await handler(changed, context);
    expect(retain).toHaveBeenCalledTimes(2);
    deferred.reject(new Error("failed retain"));
    await Promise.all([first, duplicate]);
    await handler(event, context);
    expect(retain).toHaveBeenCalledTimes(3);
  });

  it("keeps overlapping exact principal/session tuples independent", async () => {
    const { handler, event, retain } = retainIdentityFixture();
    const deferred = deferredRetain();
    retain.mockReturnValueOnce(deferred.promise);
    const first = handler(event, { agentId: "a", sessionKey: "b:c" });
    await handler(event, { agentId: "a:b", sessionKey: "c" });
    expect(retain.mock.calls.map(([principal]) => principal)).toEqual(["a", "a:b"]);
    deferred.resolve({ queued: false, bank: "main" });
    await first;
  });

  it("retains a revisited session in a new document after digest-state eviction", async () => {
    const { handler, event, retain } = retainIdentityFixture();
    const original = { agentId: "main", sessionKey: "original" };
    await handler(event, original);
    for (let index = 0; index < 1000; index++) {
      await handler(event, { agentId: "main", sessionKey: `other-${index}` });
    }
    await handler(event, original);

    const documentIds = retain.mock.calls.map(([, request]) => request.documentId);
    expect(documentIds).toHaveLength(1002);
    expect(new Set(documentIds).size).toBe(1002);
  });

  it.each([
    ["room/a", "room_a"],
    ["room__a", "room_a"],
    [" room ", "room"],
    ["", "session"],
    [undefined, "session"],
    [undefined, ""],
  ])("keeps exact session identities %j and %j independent", async (firstSession, secondSession) => {
    const { handler, event, retain } = retainIdentityFixture();
    await handler(event, { agentId: "main", sessionKey: firstSession });
    await handler(event, { agentId: "main", sessionKey: secondSession });

    expect(retain).toHaveBeenCalledTimes(2);
    expect(retain.mock.calls[0][1].documentId).not.toBe(retain.mock.calls[1][1].documentId);
  });

  it("keeps documents independent for principals writing the same session to a shared bank", async () => {
    const { handler, event, retain, sink } = retainIdentityFixture();
    await handler(event, { agentId: "main", sessionKey: "shared" });
    await handler(event, { agentId: "backend", sessionKey: "shared" });

    expect(sink.retains.map(({ bank }) => bank)).toEqual(["main", "main"]);
    expect(retain.mock.calls[0][1].documentId).not.toBe(retain.mock.calls[1][1].documentId);
  });

  it("does not suppress distinct principal/session tuples containing colons", async () => {
    const { handler, event, retain } = retainIdentityFixture();
    await handler(event, { agentId: "a", sessionKey: "b:c" });
    await handler(event, { agentId: "a:b", sessionKey: "c" });
    await handler(event, { agentId: "a", sessionKey: "b:c" });
    await handler(event, { agentId: "a:b", sessionKey: "c" });

    expect(retain.mock.calls.map(([principal]) => principal)).toEqual(["a", "a:b"]);
  });

  it("keeps new session documents independent after session_end clears deduplication state", async () => {
    const { sessionEnd, handler, event, retain } = retainIdentityFixture();
    const context = { agentId: "main", sessionKey: "reused" };
    await handler(event, context);
    await sessionEnd(event, context);
    await handler(event, context);

    expect(retain).toHaveBeenCalledTimes(2);
    expect(retain.mock.calls[0][1].documentId).not.toBe(retain.mock.calls[1][1].documentId);
  });

  it("auto-recall fails closed for unknown agents: no client, no injection", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    const result = await api.hook("before_prompt_build")({ prompt: "hello there" }, { agentId: "unknown-agent" });
    expect(result).toBeUndefined();
    expect(sink.constructed).toHaveLength(0);
    expect(sink.recalls).toHaveLength(0);
    expect(auditRecords(api)).toEqual([
      expect.objectContaining({
        principal: "unknown-agent",
        op: "recall",
        outcome: "failure",
        errorClass: "identity_resolution_failed",
      }),
    ]);
  });

  it("auto-recall fails closed when ctx.agentId is missing", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    expect(await api.hook("before_prompt_build")({ prompt: "hello there" }, undefined)).toBeUndefined();
    expect(await api.hook("before_prompt_build")({ prompt: "hello there" }, {})).toBeUndefined();
    expect(sink.constructed).toHaveLength(0);
  });

  it("retain hook fails closed for unknown agents without queueing", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    await api.hook("agent_end")(
      {
        context: {
          sessionEntry: { messages: [{ role: "user", content: "hi there" }] },
        },
      },
      { agentId: "ghost" },
    );
    expect(sink.constructed).toHaveLength(0);
    expect(sink.retains).toHaveLength(0);
  });

  it("knowledge tools resolve identity per tool context; unknown agent gets no tools", () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    const { factory, opts } = api.toolFactories[0];
    expect(opts?.names).toContain("agent_knowledge_recall");

    const tools = factory({ agentId: "main" }) as Array<{ name: string }>;
    expect(tools.map((t) => t.name)).toContain("agent_knowledge_create_page");
    expect(tools.map((t) => t.name)).toContain("agent_knowledge_recall");
    expect(sink.constructed).toHaveLength(0); // no client until a tool executes

    expect(factory({ agentId: "stranger" })).toBeNull();
    expect(factory({})).toBeNull();
  });

  it("keeps SDK declarations, registered names and executable tools in agreement", async () => {
    const expected = [
      "agent_knowledge_create_page",
      "agent_knowledge_delete_page",
      "agent_knowledge_get_page",
      "agent_knowledge_ingest",
      "agent_knowledge_list_pages",
      "agent_knowledge_recall",
      "agent_knowledge_update_page",
    ];
    const sdkNames = [...expected, "agent_knowledge_reflect"].sort();
    expect([...TOOL_NAMES].sort()).toEqual(sdkNames);
    expect(
      createKnowledgeTools({ apiUrl: "https://router.example.test", bankId: "main" })
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(sdkNames);
    const api = makeApi(queueDir);
    registerWithStack(api, buildRoutingStack(pluginConfig(queueDir), api.logger));
    const { factory, opts } = api.toolFactories[0];
    const tools = factory({ agentId: "main" }) as Array<{
      name: string;
      execute(id: string, params: Record<string, unknown>): Promise<unknown>;
    }>;
    expect([...(opts?.names ?? [])].sort()).toEqual(expected);
    expect(tools.map((tool) => tool.name).sort()).toEqual(expected);
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ results: [] }));
    for (const tool of tools) {
      send.mockClear();
      await expect(
        tool.execute("contract", {
          query: "facts",
          page_id: "page",
          name: "Page",
          source_query: "facts",
          title: "Document",
          content: "facts",
        }),
      ).resolves.toBeDefined();
      expect(send).toHaveBeenCalled();
    }
    expect(
      auditRecords(api)
        .map((record) => record.op)
        .sort(),
    ).toEqual(expected);
    expect(auditRecords(api).every((record) => record.outcome === "success")).toBe(true);
  });

  it("knowledge recall tool routes through the multi-bank coordinator", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
      recallResults: {
        dev: [{ text: "dev note", score: 0.9 }],
        "dev-best-practices": [{ text: "bp note", score: 0.8 }],
      },
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    const { factory } = api.toolFactories[0];
    const tools = factory({ agentId: "backend" }) as Array<{
      name: string;
      execute(
        id: string,
        params: Record<string, unknown>,
      ): Promise<{ content: Array<{ text: string }>; details: object }>;
    }>;
    const recallTool = required(
      tools.find((t) => t.name === "agent_knowledge_recall"),
      "agent_knowledge_recall",
    );
    const response = await recallTool.execute("call-1", { query: "testing" });
    expect(sink.constructed).toEqual([{ apiKey: TOKEN_BACKEND, agentHeader: "backend" }]);
    expect(sink.recalls.map((r) => r.bank)).toEqual(["dev", "dev-best-practices"]);
    expect(response.content[0].text).toContain("dev note");
    expect(response.content[0].text).toContain("bp note");
    expect(auditRecords(api)).toEqual([
      expect.objectContaining({
        principal: "backend",
        op: "agent_knowledge_recall",
        outcome: "success",
        bankId: "dev,dev-best-practices",
      }),
    ]);
  });

  it("does not register unsupported reflection and honors capped per-call recall options", async () => {
    const api = makeApi(queueDir);
    const stack = buildRoutingStack(pluginConfig(queueDir), api.logger);
    stack.config.recallMaxTokens = 100;
    stack.config.recallTypes = ["world", "observation"];
    registerWithStack(api, stack);
    const { factory, opts } = api.toolFactories[0];
    const tools = factory({ agentId: "main" }) as Array<{
      name: string;
      execute(id: string, params: Record<string, unknown>): Promise<unknown>;
    }>;
    expect(opts?.names).not.toContain("agent_knowledge_reflect");
    expect(tools.map((tool) => tool.name)).not.toContain("agent_knowledge_reflect");
    const recall = tools.find((tool) => tool.name === "agent_knowledge_recall");
    if (!recall) throw new Error("recall tool missing");
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ results: [] }));
    await recall.execute("one", { query: "q", max_tokens: 40, fact_types: ["observation"] });
    expect(send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      expect.objectContaining({ max_tokens: 20, types: ["observation"] }),
      expect.objectContaining({ max_tokens: 20, types: ["observation"] }),
    ]);
    send.mockClear();
    await recall.execute("two", { query: "q", max_tokens: 1000, types: ["world", "experience"] });
    expect(send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      expect.objectContaining({ max_tokens: 50, types: ["world"] }),
      expect.objectContaining({ max_tokens: 50, types: ["world"] }),
    ]);
    send.mockClear();
    for (const params of [
      { query: " " },
      { query: "q", max_tokens: 0 },
      { query: "q", fact_types: ["invalid"] },
      { query: "q", fact_types: ["experience"] },
    ]) {
      await expect(recall.execute("invalid", params)).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("does not inject identifiers that exceed the shared recall budget", async () => {
    const api = makeApi(queueDir);
    const stack = buildRoutingStack(pluginConfig(queueDir), api.logger);
    stack.config.recallMaxTokens = 1;
    registerWithStack(api, stack);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ results: [{ text: "test", document_id: "x".repeat(40_000) }] }),
    );
    const handler = api.handlers.get("before_prompt_build");
    if (!handler) throw new Error("recall hook missing");
    const result = await handler({ prompt: "remember facts" }, { agentId: "main" });
    expect(result).toBeUndefined();
  });

  it("exposes recall only for a read-only agent", () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    const stack = instrumentedStack(queueDir, sink);
    stack.config.agents = {
      reader: { token: TOKEN_MAIN, additionalReadBanks: ["main"] },
    };
    const credentials = new PrincipalCredentialResolver({
      ...stack.config,
      principals: stack.config.agents,
    });
    stack.credentials = credentials;
    registerWithStack(api, stack);
    const tools = api.toolFactories[0].factory({ agentId: "reader" }) as Array<{
      name: string;
    }>;
    expect(tools.map((tool) => tool.name)).toEqual([
      "agent_knowledge_list_pages",
      "agent_knowledge_get_page",
      "agent_knowledge_recall",
    ]);
  });

  it("never logs raw tokens in warnings or errors", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    await api.hook("before_prompt_build")({ prompt: "hello there" }, { agentId: "main" });
    await api.hook("agent_end")(
      {
        context: {
          sessionEntry: { messages: [{ role: "user", content: "hi" }] },
        },
      },
      { agentId: "backend" },
    );
    const sinkText = [...api.logger.warn.mock.calls, ...api.logger.error.mock.calls, ...api.logger.info.mock.calls]
      .flat()
      .map(String)
      .join("\n");
    expect(sinkText).not.toContain(TOKEN_MAIN);
    expect(sinkText).not.toContain(TOKEN_BACKEND);
  });

  it("extracts structured prompts and supports system-context positions", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
      recallResults: {
        main: [{ content: "structured memory", type: "fact", score: 1 }],
      },
    };
    const stack = instrumentedStack(queueDir, sink);
    stack.config.recallInjectionPosition = "append";
    registerWithStack(api, stack);

    const append = (await api.hook("before_prompt_build")(
      {
        messages: [
          { role: "assistant", content: "not the query" },
          {
            role: "user",
            content: [{ type: "text", text: "structured query" }],
          },
        ],
      },
      { agentId: "main" },
    )) as { appendSystemContext?: string };
    expect(append.appendSystemContext).toContain("structured memory [fact]");

    stack.config.recallInjectionPosition = "prepend";
    const prepend = (await api.hook("before_prompt_build")(
      { messages: ["plain string query"] },
      { agentId: "main" },
    )) as { prependSystemContext?: string };
    expect(prepend.prependSystemContext).toContain("structured memory");
    expect(sink.recalls.at(-1)?.query).toBe("plain string query");
  });

  it("fails closed on disabled, empty-route, and empty-prompt recall", async () => {
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    const disabledApi = makeApi(queueDir);
    const disabledStack = instrumentedStack(queueDir, sink);
    disabledStack.config.autoRecall = false;
    registerWithStack(disabledApi, disabledStack);
    expect(
      await disabledApi.hook("before_prompt_build")({ prompt: "ignored prompt" }, { agentId: "main" }),
    ).toBeUndefined();

    const api = makeApi(queueDir);
    const stack = instrumentedStack(queueDir, sink);
    stack.config.agents = { writer: { token: TOKEN_MAIN, writeBank: "main" } };
    stack.credentials = new PrincipalCredentialResolver({
      ...stack.config,
      principals: stack.config.agents,
    });
    registerWithStack(api, stack);
    expect(await api.hook("before_prompt_build")({ prompt: "valid prompt" }, { agentId: "writer" })).toBeUndefined();

    const noPromptApi = makeApi(queueDir);
    const noPromptStack = instrumentedStack(queueDir, sink);
    registerWithStack(noPromptApi, noPromptStack);
    expect(
      await noPromptApi.hook("before_prompt_build")(
        { messages: [{ role: "assistant", content: "no user prompt" }] },
        { agentId: "main" },
      ),
    ).toBeUndefined();
  });

  it("records partial and denied recall without injecting untrusted results", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    const stack = instrumentedStack(queueDir, sink);
    stack.recall.recall = vi
      .fn()
      .mockResolvedValueOnce({
        results: [{ text: "partial memory" }],
        partial: true,
        failedBanks: ["dev"],
        blockedBanks: [],
      })
      .mockRejectedValueOnce(new RecallAuthorizationError("main"))
      .mockRejectedValueOnce(new Error("network down"));
    registerWithStack(api, stack);
    const handler = api.hook("before_prompt_build");

    expect(await handler({ prompt: "first query" }, { agentId: "main" })).toBeDefined();
    expect(api.logger.warn).toHaveBeenCalledWith("partial recall: banks unavailable: dev");
    expect(await handler({ prompt: "second query" }, { agentId: "main" })).toBeUndefined();
    expect(api.logger.error).toHaveBeenCalledWith("auto-recall denied: recall authorization denied for bank main");
    expect(await handler({ prompt: "third query" }, { agentId: "main" })).toBeUndefined();
    expect(api.logger.warn).toHaveBeenCalledWith("auto-recall failed: memory operation failed");
    expect(auditRecords(api)).toEqual([
      expect.objectContaining({ principal: "main", op: "recall", outcome: "success", bankId: "main,dev" }),
      expect.objectContaining({ principal: "main", op: "recall", outcome: "failure", errorClass: "access_denied" }),
      expect.objectContaining({ principal: "main", op: "recall", outcome: "failure", errorClass: "operation_failed" }),
    ]);
  });

  it("tells the agent when the router withheld recall for one bank and keeps the other results", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
      recallResults: { main: [{ text: "main note", score: 0.9 }] },
      blockedBanks: ["dev"],
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    const result = (await api.hook("before_prompt_build")({ prompt: "a query" }, { agentId: "main" })) as {
      prependContext: string;
    };
    expect(result.prependContext).toContain("- main note");
    expect(result.prependContext).toContain(
      "Memory from bank dev was withheld by the router's content policy. This is not an empty result.",
    );
    expect(result.prependContext).toMatch(/^<hindsight_memories>[\s\S]*<\/hindsight_memories>$/);
    expect(api.logger.warn).toHaveBeenCalledWith("recall withheld by the router content policy: banks: dev");
    expect(auditRecords(api)).toEqual([
      expect.objectContaining({ principal: "main", op: "recall", outcome: "success", bankId: "main" }),
      expect.objectContaining({
        principal: "main",
        op: "recall",
        outcome: "failure",
        bankId: "dev",
        errorClass: "content_blocked",
      }),
    ]);
    const visible = JSON.stringify([result, api.logger.info.mock.calls, api.logger.warn.mock.calls]);
    expect(visible).not.toContain(BLOCKED_SECRET);
  });

  it("injects only the notice when the router withheld recall for every bank", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
      blockedBanks: ["main", "dev"],
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    const result = (await api.hook("before_prompt_build")({ prompt: "a query" }, { agentId: "main" })) as {
      prependContext: string;
    };
    expect(result.prependContext).toContain(
      "Memory from banks main, dev was withheld by the router's content policy. This is not an empty result.",
    );
    expect(result.prependContext).not.toContain(BLOCKED_SECRET);
    expect(auditRecords(api)).toEqual([
      expect.objectContaining({ op: "recall", outcome: "failure", bankId: "main,dev", errorClass: "content_blocked" }),
    ]);
  });

  it("states withheld banks in the recall tool result and never reports them as no memories", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
      recallResults: { dev: [{ text: "dev note", score: 0.9 }] } as Record<
        string,
        Array<{ text: string; score: number }>
      >,
      blockedBanks: ["dev-best-practices"],
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    const tools = api.toolFactories[0].factory({ agentId: "backend" }) as Array<{
      name: string;
      execute(id: string, params: Record<string, unknown>): Promise<{ content: Array<{ text: string }> }>;
    }>;
    const recallTool = required(
      tools.find((t) => t.name === "agent_knowledge_recall"),
      "agent_knowledge_recall",
    );
    const partial = await recallTool.execute("call-1", { query: "testing" });
    expect(partial.content[0].text).toBe(
      "- dev note\n\nMemory from bank dev-best-practices was withheld by the router's content policy. This is not an empty result.",
    );
    sink.blockedBanks = ["dev", "dev-best-practices"];
    const all = await recallTool.execute("call-2", { query: "testing" });
    expect(all.content[0].text).toBe(
      "Memory from banks dev, dev-best-practices was withheld by the router's content policy. This is not an empty result.",
    );
    expect(auditRecords(api)).toEqual([
      expect.objectContaining({ op: "agent_knowledge_recall", outcome: "success", bankId: "dev" }),
      expect.objectContaining({
        op: "agent_knowledge_recall",
        outcome: "failure",
        bankId: "dev-best-practices",
        errorClass: "content_blocked",
      }),
      expect.objectContaining({
        op: "agent_knowledge_recall",
        outcome: "failure",
        bankId: "dev,dev-best-practices",
        errorClass: "content_blocked",
      }),
    ]);
    expect(JSON.stringify([partial, all, api.logger.info.mock.calls])).not.toContain(BLOCKED_SECRET);
  });

  it("enforces retain filters, reports failures, and manages the flush service", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    const stack = instrumentedStack(queueDir, sink);
    stack.config.ignoreSessionPatterns = ["ignore:*"];
    stack.config.statelessSessionPatterns = ["stateless:*"];
    stack.config.excludeProviders = ["blocked"];
    const retainMock = vi
      .fn()
      .mockResolvedValueOnce({ queued: true, bank: "main" })
      .mockRejectedValueOnce(new RetainAuthorizationError("main"))
      .mockRejectedValueOnce(new Error("retain unavailable"));
    stack.retain.retain = retainMock;
    const flush = vi.spyOn(stack.retain, "flushQueues").mockResolvedValue();
    registerWithStack(api, stack);
    const handler = api.hook("agent_end");
    const event = { messages: [{ role: "user", content: "remember this" }] };

    await handler(event, { agentId: "main", sessionKey: "ignore:one" });
    await handler(event, { agentId: "main", sessionKey: "stateless:one" });
    await handler(event, {
      agentId: "main",
      sessionKey: "normal:one",
      messageProvider: "blocked",
    });
    await handler({ messages: [] }, { agentId: "main", sessionKey: "normal:empty" });
    await handler(event, { agentId: "main", sessionKey: "normal:queued" });
    expect(api.logger.warn).toHaveBeenCalledWith("retain buffered for agent main (bank: main)");
    await handler(event, { agentId: "main", sessionKey: "normal:denied" });
    expect(api.logger.error).toHaveBeenCalledWith("retain denied: retain authorization denied for bank main");
    await handler(event, { agentId: "main", sessionKey: "normal:failed" });
    expect(api.logger.error).toHaveBeenCalledWith("retain failed: memory operation failed");

    expect(retainMock).toHaveBeenCalledTimes(3);
    expect(retainMock.mock.calls.map(([, request]) => request.documentId)).toEqual([
      expect.stringMatching(/^openclaw:[a-f0-9]{64}:[a-f0-9-]{36}$/),
      expect.stringMatching(/^openclaw:[a-f0-9]{64}:[a-f0-9-]{36}$/),
      expect.stringMatching(/^openclaw:[a-f0-9]{64}:[a-f0-9-]{36}$/),
    ]);
    expect(auditRecords(api)).toEqual([
      expect.objectContaining({ principal: "main", op: "retain", outcome: "success", bankId: "main" }),
      expect.objectContaining({ principal: "main", op: "retain", outcome: "failure", errorClass: "access_denied" }),
      expect.objectContaining({ principal: "main", op: "retain", outcome: "failure", errorClass: "operation_failed" }),
    ]);
    expect(JSON.stringify(auditRecords(api))).not.toContain("remember this");

    await api.services[0].start();
    expect(flush).toHaveBeenCalledOnce();
    await api.services[0].stop();
  });

  it("does not retain when autoRetain is disabled", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    const stack = instrumentedStack(queueDir, sink);
    stack.config.autoRetain = false;
    const retainSpy = vi.spyOn(stack.retain, "retain");
    registerWithStack(api, stack);
    await api.hook("agent_end")(
      {
        context: {
          sessionEntry: {
            messages: [{ role: "user", content: "remember this" }],
          },
        },
      },
      { agentId: "main", sessionKey: "agent:main:main" },
    );
    expect(retainSpy).not.toHaveBeenCalled();
    expect(sink.constructed).toHaveLength(0);
  });

  it("skips retain for read-only agents without a write bank", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    const stack = instrumentedStack(queueDir, sink);
    stack.config.agents = {
      reader: { token: TOKEN_MAIN, additionalReadBanks: ["main"] },
    };
    stack.credentials = new PrincipalCredentialResolver({
      ...stack.config,
      principals: stack.config.agents,
    });
    const retainSpy = vi.spyOn(stack.retain, "retain");
    registerWithStack(api, stack);
    await api.hook("agent_end")(
      {
        context: {
          sessionEntry: {
            messages: [{ role: "user", content: "remember this" }],
          },
        },
      },
      { agentId: "reader", sessionKey: "agent:reader:main" },
    );
    expect(retainSpy).not.toHaveBeenCalled();
    expect(sink.constructed).toHaveLength(0);
  });

  it("non-recall knowledge tools pass through to the bank API with details attached", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    const tools = api.toolFactories[0].factory({ agentId: "main" }) as Array<{
      name: string;
      execute(
        id: string,
        params: Record<string, unknown>,
      ): Promise<{ content: Array<{ text: string }>; details: object }>;
    }>;
    const createPage = required(
      tools.find((t) => t.name === "agent_knowledge_create_page"),
      "agent_knowledge_create_page",
    );
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "preferences", name: "Preferences" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    try {
      const result = await createPage.execute("call-1", {
        page_id: "preferences",
        name: "Preferences",
        source_query: "What are the user's preferences?",
      });
      expect(result.details).toEqual({});
      expect(result.content[0].text).toContain("preferences");
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toContain("/v1/default/banks/main/mental-models");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN_MAIN}`);
      expect(auditRecords(api)).toEqual([
        expect.objectContaining({
          principal: "main",
          op: "agent_knowledge_create_page",
          outcome: "success",
          bankId: "main",
        }),
      ]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("records a bounded audit class when a knowledge tool call fails", async () => {
    const api = makeApi(queueDir);
    const sink = {
      constructed: [] as Array<{ apiKey: string; agentHeader: string }>,
      recalls: [] as Array<{ bank: string; query: string }>,
      retains: [] as Array<{ bank: string; content: string }>,
    };
    registerWithStack(api, instrumentedStack(queueDir, sink));
    const tools = api.toolFactories[0].factory({ agentId: "main" }) as Array<{
      name: string;
      execute(
        id: string,
        params: Record<string, unknown>,
      ): Promise<{ content: Array<{ text: string }>; details: object }>;
    }>;
    const listPages = required(
      tools.find((t) => t.name === "agent_knowledge_list_pages"),
      "agent_knowledge_list_pages",
    );
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 500 }));
    try {
      await expect(listPages.execute("call-1", {})).rejects.toThrow("memory request failed (500)");
    } finally {
      fetchMock.mockRestore();
    }
    expect(auditRecords(api)).toEqual([
      expect.objectContaining({
        principal: "main",
        op: "agent_knowledge_list_pages",
        outcome: "failure",
        bankId: "main",
        errorClass: "router_request_failed",
      }),
    ]);
  });

  describe("retain replay lifecycle", () => {
    let api: FakeApi;
    let stack: RoutingStack;
    let service: FakeApi["services"][number];

    beforeEach(() => {
      vi.useFakeTimers();
      api = makeApi(queueDir);
      stack = instrumentedStack(queueDir, { constructed: [], recalls: [], retains: [] });
      stack.config.retainQueueFlushIntervalMs = 100;
      registerWithStack(api, stack);
      service = api.services[0];
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("owns one interval across concurrent starts, repeated stops and restart", async () => {
      const flush = vi.spyOn(stack.retain, "flushQueues").mockResolvedValue();
      await Promise.all([service.start(), service.start(), service.start()]);
      await vi.advanceTimersByTimeAsync(0);
      expect(flush).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(flush).toHaveBeenCalledTimes(2);
      await Promise.all([service.stop(), service.stop()]);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1000);
      expect(flush).toHaveBeenCalledTimes(2);
      await service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(flush).toHaveBeenCalledTimes(3);
      await service.stop();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(["rejection", "synchronous throw"])(
      "observes an initial %s and retries without duplicate timers",
      async (failure) => {
        const flush = vi.spyOn(stack.retain, "flushQueues").mockResolvedValue();
        const secretError = new Error(`private transcript ${TOKEN_MAIN}`);
        if (failure === "rejection") flush.mockRejectedValueOnce(secretError);
        else
          flush.mockImplementationOnce(() => {
            throw secretError;
          });
        await service.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(api.logger.error).toHaveBeenCalledExactlyOnceWith("retain queue flush failed: memory operation failed");
        expect(vi.getTimerCount()).toBe(1);
        await service.start();
        await vi.advanceTimersByTimeAsync(100);
        expect(flush).toHaveBeenCalledTimes(2);
        await service.stop();
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it("unwinds a failed timer setup and allows a subsequent start", async () => {
      const flush = vi.spyOn(stack.retain, "flushQueues").mockResolvedValue();
      vi.spyOn(globalThis, "setInterval").mockImplementationOnce(() => {
        throw new Error("timer unavailable");
      });
      await expect(service.start()).rejects.toThrow("timer unavailable");
      expect(flush).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      await service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(flush).toHaveBeenCalledOnce();
      await service.stop();
    });

    it("returns from startup while replay is deferred and never overlaps interval flushes", async () => {
      let complete!: () => void;
      const replay = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const flush = vi.spyOn(stack.retain, "flushQueues").mockReturnValueOnce(replay).mockResolvedValue(undefined);
      await service.start();
      await vi.advanceTimersByTimeAsync(500);
      expect(flush).toHaveBeenCalledTimes(1);
      complete();
      await vi.advanceTimersByTimeAsync(100);
      expect(flush).toHaveBeenCalledTimes(2);
      await service.stop();
    });

    it("waits for active replay and serializes starts arriving during stop", async () => {
      let complete!: () => void;
      const replay = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const flush = vi.spyOn(stack.retain, "flushQueues").mockReturnValueOnce(replay).mockResolvedValue(undefined);
      await service.start();
      let stopped = false;
      const stop = service.stop().then(() => {
        stopped = true;
      });
      const restart = Promise.all([service.start(), service.start()]);
      await vi.advanceTimersByTimeAsync(500);
      expect(stopped).toBe(false);
      expect(flush).toHaveBeenCalledTimes(1);
      complete();
      await stop;
      await restart;
      await vi.advanceTimersByTimeAsync(0);
      expect(flush).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);
      expect(api.logger.warn).not.toHaveBeenCalled();
      await service.stop();
    });

    it.each(["completion", "timeout"])("honors the latest stop when a restart waits for replay %s", async (outcome) => {
      let complete!: () => void;
      const replay = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const flush = vi.spyOn(stack.retain, "flushQueues").mockReturnValueOnce(replay).mockResolvedValue(undefined);
      await service.start();
      const firstStop = service.stop();
      const restart = service.start();
      const lastStop = service.stop();
      if (outcome === "completion") complete();
      else await vi.advanceTimersByTimeAsync(1000);
      await Promise.all([firstStop, restart, lastStop]);
      expect(vi.getTimerCount()).toBe(0);
      complete();
      await vi.advanceTimersByTimeAsync(500);
      expect(flush).toHaveBeenCalledTimes(1);
      await service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(flush).toHaveBeenCalledTimes(2);
      await service.stop();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("bounds shutdown, preserves pending durable work and owns unfinished replay across restart", async () => {
      const client = stack.clients.forAgent(stack.credentials.resolve("main"));
      const retain = vi
        .spyOn(client, "retain")
        .mockRejectedValueOnce(Object.assign(new Error("unavailable"), { statusCode: 503 }));
      await stack.retain.retain("main", { content: "durable pending transcript" });
      const queueFile = join(queueDir, "hindsight-retain-queue.main.jsonl");
      let complete!: () => void;
      retain.mockImplementation(
        () =>
          new Promise<Record<string, unknown>>((resolve) => {
            complete = () => resolve({});
          }),
      );
      const flush = vi.spyOn(stack.retain, "flushQueues");
      await service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(retain).toHaveBeenCalledTimes(2);
      let stopped = false;
      const stop = Promise.all([service.stop(), service.stop()]).then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await stop;
      expect(vi.getTimerCount()).toBe(0);
      expect(JSON.parse(readFileSync(queueFile, "utf8")).content).toBe("durable pending transcript");
      expect(api.logger.warn).toHaveBeenCalledExactlyOnceWith(
        "retain queue shutdown wait expired; active replay may finish after stop",
      );
      await service.start();
      await vi.advanceTimersByTimeAsync(500);
      expect(flush).toHaveBeenCalledTimes(1);
      complete();
      await vi.advanceTimersByTimeAsync(0);
      expect(existsSync(queueFile)).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(flush).toHaveBeenCalledTimes(2);
      await service.stop();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
