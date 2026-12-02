import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import plugin, { PLUGIN_ID, type RoutingStack } from "../src/plugin.js";
import { deriveBankId } from "../src/upstream/coding-agents/src/core/bank";
import { applyBankConfig, loadConfig, resolveConfig } from "../src/upstream/coding-agents/src/core/config";
import { HindsightClient, RateLimitedError } from "../src/upstream/coding-agents/src/core/hindsight";
import { buildHookOutput } from "../src/upstream/coding-agents/src/core/hook";
import { buildKnowledgeTools } from "../src/upstream/coding-agents/src/core/knowledge-tools";
import { buildRetain } from "../src/upstream/coding-agents/src/core/retain-hook";
import { readSessionCache, writeSessionCache } from "../src/upstream/coding-agents/src/core/session-cache";
import { buildSessionStartContext } from "../src/upstream/coding-agents/src/core/session-start";
import { run as install, parseJsonc } from "../src/upstream/coding-agents/src/installer";
import { selectTools } from "../src/upstream/coding-agents/src/mcp-server";
import { stageNativeKeychain } from "../src/upstream/coding-agents/src/native-storage";
import { required } from "./helpers/required.js";

const dirs: string[] = [];
const token = `mr_codex_${"b".repeat(64)}`;
const { parse: parseToml } = createRequire(new URL("../src/upstream/coding-agents/package.json", import.meta.url))(
  "smol-toml",
) as { parse: (text: string) => { mcp_servers: { hindsight: CodexRegistration } } };
interface CodexRegistration {
  command: string;
  args: string[];
  env_vars: (string | { name: string; source?: "local" | "remote" })[];
  env: Record<string, string>;
  startup_timeout_sec?: number;
  tool_timeout_sec?: number;
  enabled?: boolean;
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  dirs.splice(0).forEach((p) => {
    rmSync(p, { recursive: true, force: true });
  });
});
let cachedPackage: string | undefined;
function codingAgentsPackage() {
  // packages/ is gitignored; pack the tarball from source on demand.
  if (!cachedPackage) {
    const source = new URL("../src/upstream/coding-agents", import.meta.url).pathname;
    // Not tracked in `dirs`: the cache must survive afterEach cleanup.
    const dir = mkdtempSync(join(tmpdir(), "coding-agents-pack-"));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    const [{ filename }] = JSON.parse(
      execFileSync("npm", ["pack", "--pack-destination", dir, "--json"], { cwd: source, encoding: "utf8" }),
    );
    cachedPackage = join(dir, filename);
  }
  return cachedPackage;
}
beforeAll(() => {
  // Pack the freshly built output once; npm pack exceeds the default per-test timeout.
  codingAgentsPackage();
}, 120000);
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "upstream-router-"));
  dirs.push(dir);
  const path = join(dir, "managed.json");
  writeFileSync(
    path,
    JSON.stringify({
      routerUrl: "https://router.test",
      queueDir: join(dir, "queue"),
      principals: {
        "claude-code": { writeBank: "A", tokenEnv: "UPSTREAM_TEST_TOKEN", mapPathToBank: { [process.cwd()]: "A" } },
        opencode: { writeBank: "A", tokenEnv: "UPSTREAM_TEST_TOKEN", mapPathToBank: { [process.cwd()]: "A" } },
        codex: {
          writeBank: "A",
          additionalReadBanks: ["B"],
          tokenEnv: "UPSTREAM_TEST_TOKEN",
          mapPathToBank: { [dir]: "A", [process.cwd()]: "A" },
        },
      },
    }),
  );
  vi.stubEnv("HINDSIGHT_ROUTER_CONFIG", path);
  vi.stubEnv("UPSTREAM_TEST_TOKEN", token);
  return dir;
}
it("upstream config cannot override harness, credentials, endpoint or bank assignment", () => {
  const dir = setup();
  const path = join(dir, "normal.json");
  writeFileSync(
    path,
    JSON.stringify({
      harness: "opencode",
      apiToken: "plaintext",
      apiUrl: "https://evil.test",
      bankId: "hidden",
      dynamicBankId: true,
      banks: { A: { bank: "hidden", apiToken: "plaintext" } },
    }),
  );
  expect(() => loadConfig({ harness: "codex", path })).toThrow("memory access denied");
  const settings = JSON.parse(readFileSync(path, "utf8"));
  delete settings.apiUrl;
  writeFileSync(path, JSON.stringify(settings));
  const cfg = loadConfig({ harness: "codex", path });
  expect(cfg).toMatchObject({
    harness: "codex",
    routerHarness: "codex",
    apiUrl: "https://router.test",
    apiToken: undefined,
    dynamicBankId: false,
    autoUpdate: false,
  });
  expect(deriveBankId(cfg, dir, "codex")).toBe("A");
  expect(applyBankConfig(cfg, "A", dir)).toMatchObject({
    bankId: "A",
    cfg: { apiToken: undefined, apiUrl: "https://router.test" },
  });
  expect(() => deriveBankId(cfg, "/unmapped", "codex")).toThrow("memory access denied");
});
it("upstream client uses managed authentication, reflects banks in order, and guards arbitrary requests", async () => {
  setup();
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (_url, init) =>
      Response.json(init?.method === "POST" ? { text: "memory", operation_id: "op" } : {}),
    );
  const client = new HindsightClient({
    routerHarness: "codex",
    apiUrl: "https://router.test",
    apiToken: "plaintext",
    bank: "A",
  });
  expect(await client.reflect("query", { timeoutMs: 100 })).toBe("memory");
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["https://router.test/v1/default/banks/A/reflect"]);
  await client.retain("text", "context", "doc", [], "conversation");
  expect(client.opIds).toEqual(["op"]);
  await expect(client.req("PATCH", "https://router.test/v1/default/banks/B/config", {})).rejects.toThrow(
    "memory access denied",
  );
  await expect(client.req("GET", "https://router.test/v1/default/banks/hidden/config")).rejects.toThrow(
    "memory access denied",
  );
  expect(JSON.stringify(client)).not.toContain(token);
  expect(
    fetch.mock.calls.every(([, init]) => new Headers(init?.headers).get("authorization") === `Bearer ${token}`),
  ).toBe(true);
});
it("upstream client requires a known harness and discards all reads on authorization failure", async () => {
  setup();
  expect(() => new HindsightClient({ apiUrl: "https://router.test", bank: "A" })).toThrow("memory access denied");
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
    .mockResolvedValueOnce(Response.json({ text: "must disappear" }));
  const client = new HindsightClient({
    routerHarness: "codex",
    apiUrl: "https://router.test",
    bank: "A",
  });
  await expect(client.reflect("q", { timeoutMs: 100 })).rejects.toThrow();
});

it("fetches freshly authorized page lists even when roster injection cadence is above one", async () => {
  const dir = setup();
  const cacheFile = join(dir, "cache.json");
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ roots: [] }));
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  const cfg = resolveConfig({ autoInject: "none", pageRefreshEveryTurns: 100 });
  await buildHookOutput({ harness: "codex", prompt: "first prompt", cfg, client, cacheFile });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(readSessionCache(cacheFile).pages).toBeUndefined();
  fetch.mockResolvedValue(new Response("forbidden", { status: 403 }));
  await expect(buildHookOutput({ harness: "codex", prompt: "next prompt", cfg, client, cacheFile })).rejects.toThrow(
    "memory access denied",
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(() => client.assertAuthorized()).toThrow("memory access denied");
});

it("drops cached memory and suppresses successful reflect when page access is denied", async () => {
  const dir = setup();
  const cacheFile = join(dir, "cache.json");
  writeSessionCache(cacheFile, {
    pages: { atTurn: 1, list: [{ id: "secret", title: "old-bank" }] },
    reflectAnswer: "old content",
  });
  expect(readSessionCache(cacheFile)).toEqual({ reflectAnswer: "" });
  rmSync(cacheFile);
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ text: "must not escape" }))
    .mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
  const client = new HindsightClient({
    routerHarness: "codex",
    apiUrl: "https://router.test",
    bank: "A",
  });
  await expect(
    buildHookOutput({
      harness: "codex",
      prompt: "query",
      cfg: resolveConfig({ autoReflect: true }),
      client,
      cacheFile,
    }),
  ).rejects.toThrow("memory access denied");
  expect(() => client.assertAuthorized()).toThrow("memory access denied");
});

it("lets page tools address assigned read banks while denying hidden banks and mutations", async () => {
  setup();
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ content: "page" }));
  const client = new HindsightClient({
    routerHarness: "codex",
    apiUrl: "https://router.test",
    bank: "A",
  });
  const tools = buildKnowledgeTools(client, "A", { harness: "codex" });
  const read = required(
    tools.find((tool) => tool.name === "hindsight_read_knowledge_page"),
    "hindsight_read_knowledge_page",
  );
  const result = await read.handler({ bankId: "B", page_id: "page" });
  expect(result.isError).not.toBe(true);
  expect(fetch.mock.calls[0][0]).toContain("/banks/B/pages/page");
  expect((await read.handler({ bankId: "hidden", page_id: "page" })).isError).toBe(true);
  const write = required(
    tools.find((tool) => tool.name === "hindsight_ingest_document"),
    "hindsight_ingest_document",
  );
  expect((await write.handler({ bankId: "B", title: "doc", content: "text" })).isError).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("installs harness-specific MCP identities without migrating or storing tokens", () => {
  const dir = setup();
  execFileSync("tar", ["-xzf", codingAgentsPackage(), "-C", dir]);
  const packageRoot = join(dir, "package");
  const cli = vi.fn(() => true);
  const context = {
    home: dir,
    pkgRoot: packageRoot,
    dist: join(packageRoot, "dist"),
    interactive: false,
    claudeMcp: cli,
    nodeSqlite: () => true,
    readLegacy: vi.fn(() => {
      throw new Error("must not migrate old credentials");
    }),
  };
  expect(install(["install", "codex", "claude-code", "opencode"], context)).toBe(0);
  expect(context.readLegacy).not.toHaveBeenCalled();
  expect(readFileSync(join(dir, ".codex", "config.toml"), "utf8")).toContain("codex");
  expect(cli.mock.calls.flat(2).join(" ")).toContain("HINDSIGHT_MCP_HARNESS=claude-code");
  expect(install(["install", "codex", "--api-token", "plaintext"], context)).toBe(1);
});

it.each([
  ["C# setup", "C++ setup"],
  ["a b", "a-b"],
  ["Runbook", "runbook"],
  ["Notes", " Notes "],
  ["记忆文档一", "记忆文档二"],
  ["Résumé", "Re\u0301sume\u0301"],
  ["\ud800", "\ud801"],
  ["\ufffd", "\ud800"],
  ["!!!", "???"],
])(
  "ingest handlers keep exact titles distinct and update the same document across hosts: %j / %j",
  async (title, otherTitle) => {
    const dir = setup();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const documents = new Map<string, string>([["c-setup", "legacy content"]]);
    const sentIds: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://router.test/v1/default/banks/A/memories");
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body)) as { items: Array<{ document_id: string; content: string }> };
      const item = body.items[0];
      documents.set(item.document_id, item.content);
      sentIds.push(item.document_id);
      return Response.json({});
    });
    const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
    const coding = buildKnowledgeTools(client, "A").find((tool) => tool.name === "hindsight_ingest_document");
    const mcp = selectTools(loadConfig({ harness: "codex" }), client, "A", { cwd: dir, harness: "codex" }).find(
      (tool) => tool.name === "hindsight_ingest_document",
    );
    let openclawTools: Array<{ name: string; execute(id: string, params: Record<string, unknown>): Promise<unknown> }> =
      [];
    const routerConfig = {
      routerUrl: "https://router.test",
      agents: { codex: { token, writeBank: "A" } },
      enableKnowledgeTools: true,
      queueDir: join(dir, "queue"),
    } satisfies RoutingStack["config"];
    plugin({
      config: {
        plugins: {
          entries: {
            [PLUGIN_ID]: {
              config: routerConfig,
            },
          },
        },
      },
      logger,
      on: vi.fn(),
      registerService: vi.fn(),
      registerTool(factory) {
        openclawTools = factory({ agentId: "codex" }) as typeof openclawTools;
      },
    });
    const openclaw = openclawTools.find((tool) => tool.name === "agent_knowledge_ingest");
    if (!coding || !mcp || !openclaw) throw new Error("ingest tool missing");
    const handlers = [coding.handler, mcp.handler, (args: Record<string, unknown>) => openclaw.execute("call", args)];
    for (const handler of handlers) {
      expect(await handler({ title, content: "first document" })).not.toMatchObject({ isError: true });
      expect(await handler({ title: otherTitle, content: "second document" })).not.toMatchObject({ isError: true });
      expect(await handler({ title, content: "updated first document" })).not.toMatchObject({ isError: true });
      const [firstId, secondId, updatedId] = sentIds.slice(-3);
      expect(firstId).not.toBe(secondId);
      expect(updatedId).toBe(firstId);
      expect(documents).toEqual(
        new Map([
          ["c-setup", "legacy content"],
          [firstId, "updated first document"],
          [secondId, "second document"],
        ]),
      );
    }
    expect(sentIds).toHaveLength(9);
  },
);

it("runs the packaged Codex hook with harness-bound credentials and fails closed without them", () => {
  const dir = setup();
  execFileSync("tar", ["-xzf", codingAgentsPackage(), "-C", dir]);
  const normal = join(dir, "normal.json");
  writeFileSync(
    normal,
    JSON.stringify({
      autoSeed: false,
      codebaseSurvey: false,
      autoReflect: true,
      pageRefreshEveryTurns: 1,
    }),
  );
  const trace = join(dir, "trace.jsonl");
  const shim = join(dir, "fetch.mjs");
  writeFileSync(
    shim,
    `import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (url, init) => {
      appendFileSync(process.env.TEST_TRACE, JSON.stringify({ url, authorization: new Headers(init.headers).get('authorization') }) + '\\n');
      return Response.json(String(url).endsWith('/reflect') ? { text: 'packaged memory' } : { roots: [] });
    };`,
  );
  const args = ["--import", shim, join(dir, "package", "dist", "codex-hook.js")];
  const env = {
    ...process.env,
    HINDSIGHT_CONFIG: normal,
    TEST_TRACE: trace,
    HINDSIGHT_DIAG_FILE: join(dir, "diag.jsonl"),
  };
  const input = JSON.stringify({
    prompt: "What decisions did we make?",
    session_id: dir.split("/").at(-1),
    cwd: dir,
    harness: "opencode",
    bankId: "hidden",
  });
  const output = execFileSync(process.execPath, args, {
    input,
    env,
    encoding: "utf8",
  });
  expect(output).toContain("packaged memory");
  const requests = readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { url: string; authorization: string });
  expect(requests.map((request) => request.url)).toEqual([
    "https://router.test/v1/default/banks/A/reflect",
    "https://router.test/v1/default/banks/A/pages/tree",
  ]);
  expect(requests.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
  const denied = spawnSync(process.execPath, args, {
    input,
    env: { ...env, UPSTREAM_TEST_TOKEN: "" },
    encoding: "utf8",
  });
  expect(denied.status).toBe(1);
  expect(denied.stdout).toBe("");
  expect(denied.stderr).not.toContain(token);
  expect(readFileSync(trace, "utf8").trim().split("\n")).toHaveLength(2);
});

it.each(["", "\n"])("Codex uninstall preserves adjacent tables with EOF suffix %j", (ending) => {
  const dir = setup();
  mkdirSync(join(dir, ".codex"));
  const path = join(dir, ".codex", "config.toml");
  const kept = '[mcp_servers.other]\ncommand = "other"\n\n[features]\nhooks = true\n';
  writeFileSync(path, `${ownedCodexRegistration(dir)}\n${kept}[mcp_servers.hindsight.env]\nTOKEN = "old"${ending}`);
  expect(
    install(["uninstall", "codex"], {
      home: dir,
      pkgRoot: dir,
      dist: join(dir, "dist"),
      interactive: false,
    }),
  ).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(kept);
});

function ownedCodexRegistration(dir: string): string {
  return `[mcp_servers.hindsight]\ncommand = "node"\nargs = [${JSON.stringify(join(dir, ".hindsight", "coding-agents", "dist", "mcp-server.js"))}]\n`;
}

function installPackagedCodex(dir: string) {
  execFileSync("tar", ["-xzf", codingAgentsPackage(), "-C", dir]);
  return spawnSync(process.execPath, [join(dir, "package", "dist", "installer.js"), "install", "codex"], {
    env: { ...process.env, HOME: dir },
    cwd: dir,
    encoding: "utf8",
    timeout: 10000,
  });
}

it.each([undefined, "abc_"].flatMap((prefix) => ["missing", "malformed"].map((problem) => ({ prefix, problem }))))(
  "packaged CLI uninstalls $prefix with $problem managed configuration",
  ({ prefix, problem }) => {
    const dir = setup();
    const configPath = process.env.HINDSIGHT_ROUTER_CONFIG;
    if (!configPath) throw new Error("managed test configuration missing");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    writeFileSync(configPath, JSON.stringify({ ...config, toolPrefix: prefix }));
    const installed = installPackagedCodex(dir);
    expect(installed.status, installed.stderr).toBe(0);
    const id = prefix?.slice(0, -1) ?? "hindsight";
    const tomlPath = join(dir, ".codex/config.toml");
    const foreign = '[mcp_servers.foreign]\ncommand = "foreign"\n';
    writeFileSync(tomlPath, `${readFileSync(tomlPath, "utf8")}\n${foreign}`);
    if (problem === "missing") rmSync(configPath);
    else writeFileSync(configPath, "{malformed");
    const removed = spawnSync(process.execPath, [join(dir, "package/dist/installer.js"), "uninstall", "codex"], {
      env: { ...process.env, HOME: dir },
      encoding: "utf8",
      timeout: 10000,
    });
    expect(removed.status, removed.stderr).toBe(0);
    expect(readFileSync(tomlPath, "utf8")).toContain(foreign);
    expect(readFileSync(tomlPath, "utf8")).not.toContain(`[mcp_servers.${id}]`);
    expect(existsSync(join(dir, ".agents/skills", `${id}-coding-agent`))).toBe(false);
    expect(readFileSync(join(dir, ".codex/hooks.json"), "utf8")).not.toContain("codex-hook.js");
  },
);

function initializeCodexMcp(
  dir: string,
  registration: CodexRegistration,
  hostEnv: NodeJS.ProcessEnv = process.env,
  cwd = dir,
) {
  const env: NodeJS.ProcessEnv = {};
  for (const entry of ["HOME", "LOGNAME", "PATH", "SHELL", "USER", "LANG", "TMPDIR", ...registration.env_vars]) {
    if (typeof entry !== "string" && entry.source === "remote") throw new Error("remote env requires remote stdio");
    const name = typeof entry === "string" ? entry : entry.name;
    if (hostEnv[name] !== undefined) env[name] = hostEnv[name];
  }
  return spawnSync(registration.command, registration.args, {
    env: { ...env, HOME: dir, ...registration.env },
    cwd,
    input: `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "codex-env-test", version: "1" } },
    })}\n`,
    encoding: "utf8",
    timeout: 10000,
  });
}

it("initializes the staged Codex MCP server through its generated allowlist without storing credentials", () => {
  const dir = setup();
  vi.stubEnv("OTHER_PRINCIPAL_TOKEN", "unrelated-secret");
  expect(installPackagedCodex(dir).status).toBe(0);
  const toml = readFileSync(join(dir, ".codex", "config.toml"), "utf8");
  const registration = parseToml(toml).mcp_servers.hindsight;
  expect(registration.env_vars).toEqual(
    expect.arrayContaining([
      "HINDSIGHT_ROUTER_CONFIG",
      "UPSTREAM_TEST_TOKEN",
      "HINDSIGHT_CONFIG",
      "HINDSIGHT_MCP_PROJECT_CWD",
      "HINDSIGHT_DISABLED",
      "HINDSIGHT_REFLECT_TOOL_TIMEOUT_MS",
      "HINDSIGHT_LOG_FILE",
      "HINDSIGHT_DIAG_FILE",
    ]),
  );
  expect(toml).not.toContain(token);
  expect(toml).not.toContain("OTHER_PRINCIPAL_TOKEN");
  expect(registration.args).toEqual([join(dir, ".hindsight", "coding-agents", "dist", "mcp-server.js")]);
  const initialized = initializeCodexMcp(dir, registration);
  expect(initialized.error).toBeUndefined();
  expect(initialized.status, initialized.stderr).toBe(0);
  expect(JSON.parse(initialized.stdout).result.serverInfo.name).toBe("hindsight");
  for (const name of ["HINDSIGHT_ROUTER_CONFIG", "UPSTREAM_TEST_TOKEN"]) {
    const denied = initializeCodexMcp(dir, registration, { ...process.env, [name]: undefined });
    expect(denied.status).toBe(1);
    expect(denied.stdout).toBe("");
    expect(denied.stderr).not.toContain(token);
  }
});

it("forwards the optional project directory to the staged Codex MCP server", () => {
  const dir = setup();
  const unmapped = mkdtempSync(join(tmpdir(), "codex-unmapped-"));
  dirs.push(unmapped);
  vi.stubEnv("HINDSIGHT_MCP_PROJECT_CWD", dir);
  expect(installPackagedCodex(dir).status).toBe(0);
  const registration = parseToml(readFileSync(join(dir, ".codex", "config.toml"), "utf8")).mcp_servers.hindsight;
  const initialized = initializeCodexMcp(dir, registration, process.env, unmapped);
  expect(initialized.status, initialized.stderr).toBe(0);
  expect(JSON.parse(initialized.stdout).result.serverInfo.name).toBe("hindsight");
  const denied = initializeCodexMcp(
    dir,
    registration,
    { ...process.env, HINDSIGHT_MCP_PROJECT_CWD: undefined },
    unmapped,
  );
  expect(denied.status).toBe(1);
  expect(denied.stdout).toBe("");
});

it("rejects conflicting Codex launch config and preserves overrides after explicit operator migration", () => {
  const dir = setup();
  mkdirSync(join(dir, ".codex"));
  const path = join(dir, ".codex", "config.toml");
  const override = join(dir, "override.json");
  const config = JSON.parse(
    readFileSync(required(process.env.HINDSIGHT_ROUTER_CONFIG, "HINDSIGHT_ROUTER_CONFIG"), "utf8"),
  );
  config.principals.codex.tokenEnv = "CUSTOM_CODEX_TOKEN";
  writeFileSync(override, JSON.stringify(config));
  vi.stubEnv("CUSTOM_CODEX_TOKEN", token);
  writeFileSync(
    path,
    `[mcp_servers.other]\ncommand = "untouched"\n\n${ownedCodexRegistration(dir)}env_vars = ["USER_APPROVED_ENV", "HINDSIGHT_CONFIG"]\nstartup_timeout_sec = 45\ntool_timeout_sec = 180\nenabled = true\n\n[mcp_servers.hindsight.env]\nHINDSIGHT_ROUTER_CONFIG = ${JSON.stringify(override)}\nHINDSIGHT_MCP_HARNESS = "codex"\nHINDSIGHT_LOG_LEVEL = "error"\n`,
  );
  const original = readFileSync(path, "utf8");
  const rejected = installPackagedCodex(dir);
  expect(rejected.status).toBe(1);
  expect(rejected.stdout).toBe("");
  expect(rejected.stderr).not.toContain(token);
  expect(readFileSync(path, "utf8")).toBe(original);
  for (const newPath of [".hindsight", ".agents", ".codex/hooks.json", ".codex/config.toml.hindsight-backup"]) {
    expect(existsSync(join(dir, newPath))).toBe(false);
  }
  vi.stubEnv("HINDSIGHT_ROUTER_CONFIG", override);
  expect(installPackagedCodex(dir).status).toBe(0);
  const installed = readFileSync(path, "utf8");
  const registration = parseToml(installed).mcp_servers.hindsight;
  expect(registration).toMatchObject({
    startup_timeout_sec: 45,
    tool_timeout_sec: 180,
    enabled: true,
    env: { HINDSIGHT_ROUTER_CONFIG: override, HINDSIGHT_MCP_HARNESS: "codex", HINDSIGHT_LOG_LEVEL: "error" },
  });
  expect(registration.env_vars).toEqual(expect.arrayContaining(["CUSTOM_CODEX_TOKEN", "USER_APPROVED_ENV"]));
  expect(registration.env_vars).not.toContain("UPSTREAM_TEST_TOKEN");
  expect(installed).toContain('[mcp_servers.other]\ncommand = "untouched"');
  expect(installed).not.toContain(token);
  const initialized = initializeCodexMcp(dir, registration);
  expect(initialized.status, initialized.stderr).toBe(0);
  expect(JSON.parse(initialized.stdout).result.serverInfo.name).toBe("hindsight");
  expect(installPackagedCodex(dir).status).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(installed);
});

it.each(["local", "remote", undefined] as const)(
  "preserves structured Codex allowlist entries with source %s across reinstalls",
  (source) => {
    const dir = setup();
    mkdirSync(join(dir, ".codex"));
    const path = join(dir, ".codex", "config.toml");
    const sourceField = source === undefined ? "" : `, source = "${source}"`;
    const entries = [
      '"USER_STRING_ENV"',
      `{ name = "USER_STRUCTURED_ENV"${sourceField} }`,
      '{ name = "HINDSIGHT_ROUTER_CONFIG" }',
      '{ name = "UPSTREAM_TEST_TOKEN", source = "local" }',
    ];
    writeFileSync(path, `${ownedCodexRegistration(dir)}env_vars = [${entries.join(", ")}]\n`);
    expect(installPackagedCodex(dir).status).toBe(0);
    const installed = readFileSync(path, "utf8");
    const registration = parseToml(installed).mcp_servers.hindsight;
    expect(registration.env_vars.slice(0, 4)).toEqual([
      "USER_STRING_ENV",
      source === undefined ? { name: "USER_STRUCTURED_ENV" } : { name: "USER_STRUCTURED_ENV", source },
      { name: "HINDSIGHT_ROUTER_CONFIG" },
      { name: "UPSTREAM_TEST_TOKEN", source: "local" },
    ]);
    const names = registration.env_vars.map((entry) => (typeof entry === "string" ? entry : entry.name));
    expect(names.filter((name) => name === "HINDSIGHT_ROUTER_CONFIG")).toHaveLength(1);
    expect(names.filter((name) => name === "UPSTREAM_TEST_TOKEN")).toHaveLength(1);
    expect(installed).not.toContain(token);
    if (source !== "remote") {
      const initialized = initializeCodexMcp(dir, registration);
      expect(initialized.status, initialized.stderr).toBe(0);
      expect(JSON.parse(initialized.stdout).result.serverInfo.name).toBe("hindsight");
    }
    expect(installPackagedCodex(dir).status).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(installed);
  },
);

it.each([
  "7",
  '{ source = "local" }',
  '{ name = "USER_ENV", source = "unknown" }',
  `{ name = "USER_ENV", value = "${token}" }`,
])("rejects invalid structured Codex allowlist entry %# without writing host config", (entry) => {
  const dir = setup();
  mkdirSync(join(dir, ".codex"));
  const path = join(dir, ".codex", "config.toml");
  const existing = `${ownedCodexRegistration(dir)}env_vars = [${entry}]\n`;
  writeFileSync(path, existing);
  const installed = installPackagedCodex(dir);
  expect(installed.status).toBe(1);
  expect(installed.stderr).toContain(
    "installation unavailable: verify operator provisioning, harness identity, project mapping and credentials",
  );
  expect(installed.stderr).not.toContain(token);
  expect(readFileSync(path, "utf8")).toBe(existing);
  expect(existsSync(join(dir, ".codex", "hooks.json"))).toBe(false);
  expect(existsSync(`${path}.hindsight-backup`)).toBe(false);
});

it("preserves structured Codex allowlist entries written as array tables", () => {
  const dir = setup();
  mkdirSync(join(dir, ".codex"));
  const path = join(dir, ".codex", "config.toml");
  writeFileSync(
    path,
    ownedCodexRegistration(dir) +
      '\n[[mcp_servers.hindsight.env_vars]]\nname = "UPSTREAM_TEST_TOKEN"\nsource = "local"\n',
  );
  expect(installPackagedCodex(dir).status).toBe(0);
  const installed = readFileSync(path, "utf8");
  const registration = parseToml(installed).mcp_servers.hindsight;
  expect(registration.env_vars[0]).toEqual({ name: "UPSTREAM_TEST_TOKEN", source: "local" });
  const initialized = initializeCodexMcp(dir, registration);
  expect(initialized.status, initialized.stderr).toBe(0);
  expect(JSON.parse(initialized.stdout).result.serverInfo.name).toBe("hindsight");
  expect(installPackagedCodex(dir).status).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(installed);
});

it.each(["missing", "invalid", "unknown-principal"])(
  "refuses Codex installation with %s managed configuration",
  (kind) => {
    const dir = setup();
    if (kind === "missing") vi.stubEnv("HINDSIGHT_ROUTER_CONFIG", "");
    if (kind === "invalid")
      writeFileSync(required(process.env.HINDSIGHT_ROUTER_CONFIG, "HINDSIGHT_ROUTER_CONFIG"), "{invalid");
    if (kind === "unknown-principal")
      writeFileSync(required(process.env.HINDSIGHT_ROUTER_CONFIG, "HINDSIGHT_ROUTER_CONFIG"), '{"principals":{}}');
    const installed = installPackagedCodex(dir);
    expect(installed.status).toBe(1);
    expect(installed.stderr).toContain(
      "installation unavailable: verify operator provisioning, harness identity, project mapping and credentials",
    );
    expect(installed.stderr).not.toContain(token);
    expect(existsSync(join(dir, ".codex", "config.toml"))).toBe(false);
    expect(existsSync(join(dir, ".codex", "hooks.json"))).toBe(false);
  },
);

it("refuses to copy a literal managed token when repairing an existing Codex registration", () => {
  const dir = setup();
  mkdirSync(join(dir, ".codex"));
  const path = join(dir, ".codex", "config.toml");
  const existing = `${ownedCodexRegistration(dir)}env = { UPSTREAM_TEST_TOKEN = "${token}" }\n`;
  writeFileSync(path, existing);
  const installed = installPackagedCodex(dir);
  expect(installed.status).toBe(1);
  expect(installed.stderr).toContain(
    "installation unavailable: verify operator provisioning, harness identity, project mapping and credentials",
  );
  expect(installed.stderr).not.toContain(token);
  expect(readFileSync(path, "utf8")).toBe(existing);
  expect(existsSync(`${path}.hindsight-backup`)).toBe(false);
});

it("leaves malformed Codex TOML untouched without reporting its contents", () => {
  const dir = setup();
  mkdirSync(join(dir, ".codex"));
  const path = join(dir, ".codex", "config.toml");
  const existing = `[mcp_servers.hindsight]\nenv = { UPSTREAM_TEST_TOKEN = "${token}"\n`;
  writeFileSync(path, existing);
  const installed = installPackagedCodex(dir);
  expect(installed.status).toBe(1);
  expect(installed.stderr).toContain(
    "installation unavailable: verify operator provisioning, harness identity, project mapping and credentials",
  );
  expect(installed.stderr).not.toContain(token);
  expect(readFileSync(path, "utf8")).toBe(existing);
  expect(existsSync(join(dir, ".codex", "hooks.json"))).toBe(false);
});

it("parses JSONC without editing literal plugin paths and rejects malformed roots", () => {
  expect(parseJsonc('{/* comment */"plugin":["/opt/plugins/parser,].js"],}')).toEqual({
    plugin: ["/opt/plugins/parser,].js"],
  });
  for (const text of ["[]", "null", '"string"', '{"plugin": [}']) expect(parseJsonc(text)).toBeNull();
  const home = setup();
  const directory = join(home, ".config", "opencode");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "opencode.jsonc");
  writeFileSync(path, '// kept comment\n{"plugin":["/opt/plugins/parser,].js"],}');
  mkdirSync(join(home, "dist"));
  writeFileSync(join(home, "dist", "installer.js"), "runtime");
  expect(install(["install", "opencode"], { home, pkgRoot: home, dist: join(home, "dist"), interactive: false })).toBe(
    0,
  );
  const installed = readFileSync(path, "utf8");
  expect(installed).toContain("// kept comment");
  expect(parseJsonc(installed)?.plugin).toContain("/opt/plugins/parser,].js");
});

it("preserves page-search and recall options in explicitly scoped clients", async () => {
  setup();
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ results: [] }));
  const client = new HindsightClient({
    routerHarness: "codex",
    apiUrl: "https://router.test",
    bank: "A",
    pageSearchLimit: 2,
    recallOptions: { types: ["world"] },
  });
  for (const scoped of [client, client.forBank("A"), client.forBank("B")]) {
    await scoped.searchKnowledgePages("query");
    await scoped.recallObservations("query", { timeoutMs: 100 });
  }
  const searches = send.mock.calls.filter(([, init]) => init?.method === "GET");
  const recalls = send.mock.calls.filter(([, init]) => init?.method === "POST");
  expect(recalls).toHaveLength(6);
  for (const [, init] of recalls) expect(JSON.parse(String(init?.body)).types).toEqual(["world"]);
  expect(searches.map(([url]) => String(url))).toEqual([
    "https://router.test/v1/default/banks/A/pages/search?q=query&limit=2",
    "https://router.test/v1/default/banks/A/pages/search?q=query&limit=2",
    "https://router.test/v1/default/banks/B/pages/search?q=query&limit=2",
  ]);
});

it("falls back to healthy page search when every reflection bank fails", async () => {
  const dir = setup();
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).endsWith("/reflect")) return new Response("private failure body", { status: 500 });
    if (String(url).includes("/search?"))
      return Response.json({ results: [{ id: "page", name: "Recovery", snippet: "recovered fact", score: 1 }] });
    return Response.json({ roots: [] });
  });
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  const result = await buildHookOutput({
    harness: "codex",
    prompt: "query",
    cfg: resolveConfig({ autoReflect: true }),
    client,
    cacheFile: join(dir, "cache.json"),
  });
  expect(result.context).toContain("recovered fact");
  expect(send.mock.calls.filter(([url]) => String(url).includes("/search?"))).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain("private failure body");
});

it("reflects from the write bank when a read bank grants recall but not reflect", async () => {
  const dir = setup();
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const target = String(url);
    if (target.endsWith("/banks/B/reflect")) return new Response("authorization_denied", { status: 403 });
    if (target.endsWith("/reflect")) return Response.json({ text: "write bank memory" });
    if (target.endsWith("/memories/recall")) return Response.json({ results: [{ text: "recalled", score: 1 }] });
    return Response.json({ roots: [] });
  });
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  const result = await buildHookOutput({
    harness: "codex",
    prompt: "query",
    cfg: resolveConfig({ autoReflect: true }),
    client,
    cacheFile: join(dir, "cache.json"),
  });
  expect(result.context).toContain("write bank memory");
  expect(() => client.assertAuthorized()).not.toThrow();
  const reflect = required(
    buildKnowledgeTools(client, "A", { harness: "codex" }).find((tool) => tool.name === "hindsight_reflect"),
    "hindsight_reflect",
  );
  const answer = await reflect.handler({ query: "why" });
  expect(answer.isError).not.toBe(true);
  expect(JSON.stringify(answer)).toContain("write bank memory");
  expect(await client.recallObservations("query", { timeoutMs: 100 })).toEqual(["recalled"]);
  expect(send.mock.calls.some(([url]) => String(url).endsWith("/banks/B/memories/recall"))).toBe(true);
});

it("fails reflect as a permanent 403 naming reflect when the write bank denies it", async () => {
  setup();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
    String(url).endsWith("/banks/A/reflect")
      ? new Response("authorization_denied", { status: 403 })
      : Response.json({ text: "must not escape" }),
  );
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  const error = await client.reflect("query", { timeoutMs: 100 }).catch((e: unknown) => e);
  expect(error).toMatchObject({
    name: "ReflectError",
    status: 403,
    permanent: true,
    message: "reflect authorization denied for bank A",
  });
  expect(() => client.assertAuthorized()).toThrow("memory access denied");
});

it("keeps successful partial reflection and does not trigger fallback for empty successful reads", async () => {
  setup();
  const send = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ text: "usable memory" }))
    .mockImplementation(async () => Response.json({ text: "" }));
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  expect(await client.reflect("query", { timeoutMs: 100 })).toBe("usable memory");
  expect(await client.reflect("query", { timeoutMs: 100 })).toBe("");
  expect(send).toHaveBeenCalledTimes(4);
});

const BLOCKED_SECRET = "blocked secret content";
const unsafeResponse = () =>
  Response.json({ error: "hindsight_unsafe_response", message: BLOCKED_SECRET }, { status: 502 });
function diagEvents(dir: string) {
  const path = join(dir, "diag.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

it.each([
  ["with", true],
  ["without", false],
])("reports repeated packaged Codex Stop write-back failures once per streak %s the native lock", (_label, native) => {
  const dir = setup();
  const transcript = join(dir, "rollout.jsonl");
  const extendTranscript = (turns: number): void => {
    writeFileSync(
      transcript,
      Array.from({ length: turns }, (_value, index) =>
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `private transcript turn ${index}` }],
          },
        }),
      ).join("\n"),
    );
  };
  execFileSync("tar", ["-xzf", codingAgentsPackage(), "-C", dir]);
  const installed = join(dir, "package");
  if (native) stageNativeKeychain(packageRoot, installed);
  const entry = join(installed, "dist/codex-stop-hook.js");
  const launch = `
    globalThis.fetch = async (url) => {
      const status = Number(process.env.TEST_WRITE_STATUS);
      if (!String(url).endsWith('/memories') || status === 200) return Response.json({});
      return Response.json({
        error: process.env.TEST_WRITE_CODE,
        message: 'SECRET_ERROR_BODY /private/path',
      }, { status, headers: { 'retry-after': '60' } });
    };
    import(${JSON.stringify(entry)});
  `;
  const invoke = (status: number, code = "quarantine_writer_capacity_exceeded"): string => {
    const result = spawnSync(process.execPath, ["--input-type=commonjs", "-e", launch], {
      cwd: dir,
      input: JSON.stringify({ cwd: dir, session_id: "diagnostics-session", transcript_path: transcript }),
      env: {
        ...process.env,
        TMPDIR: dir,
        HINDSIGHT_LOG_FILE: join(dir, "plugin.log"),
        HINDSIGHT_DIAG_FILE: join(dir, "diag.jsonl"),
        TEST_WRITE_STATUS: String(status),
        TEST_WRITE_CODE: code,
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    return result.stdout;
  };

  extendTranscript(1);
  expect(invoke(507)).toBe("");
  const warning = { systemMessage: "Memory write-back is failing (quarantine_writer_capacity_exceeded)." };
  expect(JSON.parse(invoke(507))).toEqual(warning);
  expect(invoke(507)).toBe("");
  expect(invoke(200)).toBe("");
  extendTranscript(2);
  expect(invoke(507, "quarantine_bank_capacity_exceeded")).toBe("");
  expect(JSON.parse(invoke(507, "quarantine_bank_capacity_exceeded"))).toEqual({
    systemMessage: "Memory write-back is failing (quarantine_bank_capacity_exceeded).",
  });

  expect(invoke(200)).toBe("");
  extendTranscript(3);
  expect(invoke(429, "principal_rate_limited")).toBe("");
  expect(JSON.parse(invoke(507, "private_customer_identifier"))).toEqual({
    systemMessage: "Memory write-back is failing (operation_failed).",
  });

  expect(invoke(200)).toBe("");
  extendTranscript(4);
  expect(invoke(404, "not_found")).toBe("");
  expect(JSON.parse(invoke(404, "not_found"))).toEqual({
    systemMessage: "Memory write-back is failing (not_found).",
  });

  const diagnostics = diagEvents(dir);
  expect(diagnostics.filter(({ event }) => event === "retain_ok")).toHaveLength(3);
  const events = diagnostics.filter(({ event }) => event === "retain_failed");
  expect(events).toHaveLength(9);
  for (const event of events.slice(0, 3)) {
    expect(event).toMatchObject({ status: 507, errorCode: "quarantine_writer_capacity_exceeded" });
  }
  for (const event of events.slice(3, 5)) {
    expect(event).toMatchObject({ status: 507, errorCode: "quarantine_bank_capacity_exceeded" });
  }
  expect(events[5]).toMatchObject({ status: 429, errorCode: "principal_rate_limited" });
  expect(events[6]).toMatchObject({ status: 507 });
  expect(events[6]).not.toHaveProperty("errorCode");
  for (const event of events.slice(7)) {
    expect(event).toMatchObject({ status: 404, errorCode: "not_found" });
  }
  const log = readFileSync(join(dir, "plugin.log"), "utf8");
  expect(log).toContain('"status":507');
  expect(log).toContain('"errorCode":"quarantine_writer_capacity_exceeded"');
  expect(log).toContain('"errorCode":"quarantine_bank_capacity_exceeded"');
  expect(log).toContain('"status":404,"errorCode":"not_found"');
  expect(JSON.stringify([events, log])).not.toMatch(
    /SECRET_ERROR_BODY|private transcript|private_customer_identifier|\/private\/path/,
  );
});

it.each(["principal_concurrency_unavailable", "private_customer_identifier"])(
  "records reflection and page HTTP failures while retaining fallback (page code %s)",
  async (pageCode) => {
    const dir = setup();
    vi.stubEnv("HINDSIGHT_DIAG_FILE", join(dir, "diag.jsonl"));
    vi.stubEnv("HINDSIGHT_LOG_FILE", join(dir, "plugin.log"));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const target = String(url);
      if (target.endsWith("/reflect"))
        return Response.json({ error: "hindsight_http_error", message: BLOCKED_SECRET }, { status: 502 });
      if (target.endsWith("/pages/tree"))
        return Response.json({ error: pageCode, message: BLOCKED_SECRET }, { status: 503 });
      if (target.endsWith("/memories/recall")) return Response.json({ results: [{ text: "fallback memory" }] });
      return Response.json({ items: [] });
    });
    const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
    const result = await buildHookOutput({
      harness: "codex",
      prompt: "query",
      cfg: resolveConfig({ autoReflect: true }),
      client,
      cacheFile: join(dir, "cache.json"),
    });
    expect(result.context).toContain("fallback memory");
    const events = diagEvents(dir);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "reflect_failed",
        status: 502,
        errorCode: "hindsight_http_error",
      }),
    );
    const pages = events.find(({ event }) => event === "pages_failed");
    expect(pages).toMatchObject({ status: 503 });
    if (pageCode === "private_customer_identifier") expect(pages).not.toHaveProperty("errorCode");
    else expect(pages).toHaveProperty("errorCode", pageCode);
    const log = readFileSync(join(dir, "plugin.log"), "utf8");
    expect(log).toContain('"status":502');
    expect(log).toContain('"errorCode":"hindsight_http_error"');
    expect(log).toContain('"status":503');
    if (pageCode === "principal_concurrency_unavailable") expect(log).toContain(`"errorCode":"${pageCode}"`);
    expect(JSON.stringify([events, log])).not.toMatch(/blocked secret content|private_customer_identifier/);
  },
);

it.each(["retain", "pages"] as const)(
  "keeps an observed 502 when the %s request times out reading its error body",
  async (operation) => {
    const dir = setup();
    const logPath = join(dir, "plugin.log");
    vi.stubEnv("TMPDIR", dir);
    vi.stubEnv("HINDSIGHT_DIAG_FILE", join(dir, "diag.jsonl"));
    vi.stubEnv("HINDSIGHT_LOG_FILE", logPath);
    vi.stubEnv("HINDSIGHT_USAGE_FILE", join(dir, "usage.jsonl"));
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 15_000 ? 80 : ms));
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({ cancel });
    let attemptSignal: AbortSignal | null | undefined;
    const endpoint = operation === "retain" ? "/memories" : "/pages/tree";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (!String(url).endsWith(endpoint)) return Response.json({});
      attemptSignal = init?.signal;
      return new Response(body, { status: 502, headers: { "content-type": "application/json" } });
    });
    const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
    if (operation === "retain") {
      await buildRetain({
        harness: "codex",
        sessionId: "deadline-session",
        transcriptPath: join(dir, "transcript.jsonl"),
        readTranscript: () => [{ role: "user", content: "query" }],
        client,
      });
    } else {
      await buildHookOutput({
        harness: "codex",
        prompt: "query",
        cfg: resolveConfig({ autoInject: "none" }),
        client,
        cacheFile: join(dir, "cache.json"),
      });
    }

    expect(attemptSignal?.reason).toMatchObject({ name: "TimeoutError" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    const failure = diagEvents(dir).find(({ event }) => event === `${operation}_failed`);
    expect(failure).toMatchObject({ status: 502 });
    expect(failure).not.toHaveProperty("errorCode");
    expect(readFileSync(logPath, "utf8")).toContain('"status":502');
  },
  1000,
);

it.each([false, true])(
  "keeps a reflect 422 when its diagnostic JSON body stalls (%s)",
  async (stalled) => {
    const dir = setup();
    const logPath = join(dir, "plugin.log");
    vi.stubEnv("HINDSIGHT_DIAG_FILE", join(dir, "diag.jsonl"));
    vi.stubEnv("HINDSIGHT_LOG_FILE", logPath);
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({ cancel });
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (!String(url).endsWith("/reflect")) return Response.json({ roots: [] });
      return stalled
        ? new Response(body, { status: 422, headers: { "content-type": "application/json" } })
        : Response.json({ error: "suspicious_content", message: BLOCKED_SECRET }, { status: 422 });
    });
    const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
    await buildHookOutput({
      harness: "codex",
      prompt: "query",
      cfg: resolveConfig({ autoReflect: true, reflectTimeoutMs: 80 }),
      client,
      cacheFile: join(dir, "cache.json"),
    });

    const failures = diagEvents(dir);
    const failure = failures.find(({ event }) => event === "reflect_failed");
    expect(failure).toMatchObject({ status: 422 });
    expect(failures.some(({ event }) => String(event).startsWith("reflect_fallback_"))).toBe(false);
    expect(send.mock.calls.map(([url]) => String(url))).toEqual([
      "https://router.test/v1/default/banks/A/reflect",
      "https://router.test/v1/default/banks/A/pages/tree",
    ]);
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain('"status":422');
    expect(JSON.stringify([failures, log])).not.toContain(BLOCKED_SECRET);
    if (stalled) {
      expect(failure).not.toHaveProperty("errorCode");
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    } else {
      expect(failure).toHaveProperty("errorCode", "suspicious_content");
    }
  },
  1000,
);

it("omits HTTP status when reflection fails without a response", async () => {
  const dir = setup();
  const logPath = join(dir, "plugin.log");
  vi.stubEnv("HINDSIGHT_DIAG_FILE", join(dir, "diag.jsonl"));
  vi.stubEnv("HINDSIGHT_LOG_FILE", logPath);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).endsWith("/reflect")) throw new TypeError("fetch failed");
    if (String(url).endsWith("/memories/recall")) return Response.json({ results: [{ text: "fallback memory" }] });
    return Response.json({ roots: [] });
  });
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  const output = await buildHookOutput({
    harness: "codex",
    prompt: "query",
    cfg: resolveConfig({ autoReflect: true }),
    client,
    cacheFile: join(dir, "cache.json"),
  });
  expect(output.context).toContain("fallback memory");
  const failure = diagEvents(dir).find(({ event }) => event === "reflect_failed");
  expect(failure).toMatchObject({ timeoutMs: 20_000, errorClass: "operation_failed" });
  expect(failure).not.toHaveProperty("status");
  expect(failure).not.toHaveProperty("errorCode");
  const warning = readFileSync(logPath, "utf8")
    .split("\n")
    .find((line) => line.includes("reflect failed"));
  expect(warning).toContain('"errorClass":"operation_failed"');
  expect(warning).not.toContain('"status"');
});

it("records a denied page response without relaxing authorization", async () => {
  const dir = setup();
  vi.stubEnv("HINDSIGHT_DIAG_FILE", join(dir, "diag.jsonl"));
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ error: "unauthorized", message: BLOCKED_SECRET }, { status: 401 }),
  );
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  await expect(
    buildHookOutput({
      harness: "codex",
      prompt: "query",
      cfg: resolveConfig({ autoInject: "none" }),
      client,
      cacheFile: join(dir, "cache.json"),
    }),
  ).rejects.toThrow("memory access denied");
  const failure = diagEvents(dir).find(({ event }) => event === "pages_failed");
  expect(failure).toMatchObject({ status: 401 });
  expect(failure).not.toHaveProperty("errorCode");
  expect(() => client.assertAuthorized()).toThrow("memory access denied");
});

it("fails reflect with a clear message when the router withholds the answer of every bank", async () => {
  const dir = setup();
  vi.stubEnv("HINDSIGHT_DIAG_FILE", join(dir, "diag.jsonl"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
    String(url).endsWith("/reflect") ? unsafeResponse() : Response.json({ results: [], roots: [] }),
  );
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  const error = await client.reflect("query", { timeoutMs: 100 }).catch((e: unknown) => e);
  expect(error).toMatchObject({
    name: "ReflectWithheldError",
    status: 502,
    permanent: false,
    message: "Reflect answer from banks A, B was withheld by the router's content policy. This is not an empty answer.",
  });
  expect(() => client.assertAuthorized()).not.toThrow();
  const reflect = required(
    buildKnowledgeTools(client, "A", { harness: "codex" }).find((tool) => tool.name === "hindsight_reflect"),
    "hindsight_reflect",
  );
  const answer = await reflect.handler({ query: "why" });
  expect(answer.isError).toBe(true);
  expect(JSON.parse(answer.content[0].text)).toEqual({
    error: "Reflect answer from banks A, B was withheld by the router's content policy. This is not an empty answer.",
  });
  const result = await buildHookOutput({
    harness: "codex",
    prompt: "query",
    cfg: resolveConfig({ autoReflect: true }),
    client,
    cacheFile: join(dir, "cache.json"),
  });
  expect(result.context).toContain(
    "<hindsight_memory>\nReflect answer from banks A, B was withheld by the router's content policy. This is not an empty answer.\n</hindsight_memory>",
  );
  const events = diagEvents(dir);
  expect(events).toContainEqual(expect.objectContaining({ event: "reflect_withheld", harness: "codex", count: 2 }));
  expect(events).toContainEqual(
    expect.objectContaining({ event: "reflect_failed", status: 502, errorCode: "hindsight_unsafe_response" }),
  );
  expect(JSON.stringify([error, answer, result, events])).not.toContain(BLOCKED_SECRET);
  expect(JSON.stringify(events)).not.toMatch(/"(A|B)"|banks? [AB]/);
});

it("keeps the reflect answer of another bank and adds the withheld notice", async () => {
  const dir = setup();
  vi.stubEnv("HINDSIGHT_DIAG_FILE", join(dir, "diag.jsonl"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const target = String(url);
    if (target.endsWith("/banks/A/reflect")) return unsafeResponse();
    if (target.endsWith("/reflect")) return Response.json({ text: "read bank memory" });
    return Response.json({ roots: [] });
  });
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  expect(await client.reflect("query", { timeoutMs: 100 })).toBe(
    "read bank memory\n\nReflect answer from bank A was withheld by the router's content policy. This is not an empty answer.",
  );
  const result = await buildHookOutput({
    harness: "codex",
    prompt: "query",
    cfg: resolveConfig({ autoReflect: true }),
    client,
    cacheFile: join(dir, "cache.json"),
  });
  expect(result.context).toContain("read bank memory");
  expect(result.context).toContain("Reflect answer from bank A was withheld by the router's content policy.");
  expect(JSON.stringify(result)).not.toContain(BLOCKED_SECRET);
  expect(diagEvents(dir)).toContainEqual(expect.objectContaining({ event: "reflect_withheld", count: 1 }));
});

it("reports a plain 502 reflect failure without the withheld message", async () => {
  setup();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ error: "hindsight_http_error", message: BLOCKED_SECRET }, { status: 502 }),
  );
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  await expect(client.reflect("query", { timeoutMs: 100 })).rejects.toMatchObject({
    name: "ReflectError",
    status: 503,
    message: "reflection unavailable for all assigned banks (A: unavailable, B: unavailable)",
  });
});

it("names each bank and its failure class when reflect fails for all banks", async () => {
  const dir = setup();
  vi.stubEnv("HINDSIGHT_DIAG_FILE", join(dir, "diag.jsonl"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const target = String(url);
    if (target.endsWith("/banks/A/reflect"))
      return Response.json({ error: "principal_throttled", message: BLOCKED_SECRET }, { status: 429 });
    if (target.endsWith("/banks/B/reflect"))
      return Response.json({ error: "hindsight_timeout", message: BLOCKED_SECRET }, { status: 504 });
    return Response.json({ results: [], roots: [] });
  });
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  const message = "reflection unavailable for all assigned banks (A: rate-limited, B: timeout)";
  await expect(client.reflect("query", { timeoutMs: 100 })).rejects.toMatchObject({
    name: "ReflectError",
    status: 503,
    message,
  });
  const reflect = required(
    buildKnowledgeTools(client, "A", { harness: "codex" }).find((tool) => tool.name === "hindsight_reflect"),
    "hindsight_reflect",
  );
  const answer = await reflect.handler({ query: "why" });
  expect(answer.isError).toBe(true);
  expect(JSON.parse(answer.content[0].text)).toEqual({ error: message });
  await buildHookOutput({
    harness: "codex",
    prompt: "query",
    cfg: resolveConfig({ autoReflect: true }),
    client,
    cacheFile: join(dir, "cache.json"),
  });
  const events = diagEvents(dir);
  expect(events).toContainEqual(
    expect.objectContaining({ event: "reflect_failed", status: 504, errorCode: "hindsight_timeout" }),
  );
  expect(JSON.stringify(events)).not.toMatch(/"(A|B)"|banks? [AB]|[AB]: /);
  expect(JSON.stringify([answer, events])).not.toContain(BLOCKED_SECRET);
});

it.each([401, 403])("classifies reflect denial from HTTP %s headers before a stalled JSON body", async (status) => {
  setup();
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const body = new ReadableStream<Uint8Array>({ cancel });
  const send = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(body, { status, headers: { "content-type": "application/json" } }));
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  await expect(client.reflect("query", { timeoutMs: 100 })).rejects.toMatchObject({
    name: "ReflectError",
    status: 403,
    permanent: true,
    message: "reflect authorization denied for bank A",
    routerFailure: { status },
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(body.locked).toBe(false);
  expect(() => client.assertAuthorized()).toThrow("memory access denied");
});

it("injects the withheld notice for a blocked recall and ignores a blocked value of the wrong type", async () => {
  const dir = setup();
  vi.stubEnv("HINDSIGHT_DIAG_FILE", join(dir, "diag.jsonl"));
  let blocked: unknown = true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const target = String(url);
    if (target.endsWith("/banks/B/memories/recall"))
      return Response.json({ results: [{ text: BLOCKED_SECRET, score: 1 }], blocked });
    if (target.endsWith("/memories/recall")) return Response.json({ results: [{ text: "recalled", score: 0.5 }] });
    return Response.json({ roots: [] });
  });
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  expect(await client.recallObservations("query", { timeoutMs: 100 })).toEqual([
    "recalled",
    "Memory from bank B was withheld by the router's content policy. This is not an empty result.",
  ]);
  const result = await buildHookOutput({
    harness: "codex",
    prompt: "query",
    cfg: resolveConfig({ autoInject: "recall" }),
    client,
    cacheFile: join(dir, "cache.json"),
  });
  expect(result.context).toContain("- recalled");
  expect(result.context).toContain(
    "- Memory from bank B was withheld by the router's content policy. This is not an empty result.",
  );
  const events = diagEvents(dir);
  expect(events).toContainEqual(expect.objectContaining({ event: "recall_withheld", harness: "codex", count: 1 }));
  expect(JSON.stringify([result, events])).not.toContain(BLOCKED_SECRET);
  blocked = "true";
  expect(await client.recallObservations("query", { timeoutMs: 100 })).toEqual([BLOCKED_SECRET, "recalled"]);
});

it("translates router rate limits into bounded coding retain recovery errors", async () => {
  setup();
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response("private rate-limit body", { status: 429, headers: { "Retry-After": "8" } }),
  );
  const client = new HindsightClient({ routerHarness: "codex", apiUrl: "https://router.test", bank: "A" });
  await expect(client.retain("content", "context", "doc", [], "conversation")).rejects.toMatchObject({
    name: "RateLimitedError",
    retryAfterMs: 8000,
  });
  await expect(client.req("GET", client.bankUrl("/operations/op"))).rejects.toBeInstanceOf(RateLimitedError);
  const tolerated = await client.req("GET", client.bankUrl("/operations/op"), undefined, [429]);
  expect(tolerated.status).toBe(429);
  expect(await tolerated.text()).toBe("");
});

it.each([{ disabled: true }, { banks: { A: { disabled: true } } }])(
  "returns inert managed host memory for disabled settings %j",
  async (settings) => {
    const dir = setup();
    const config = join(dir, "disabled.json");
    writeFileSync(config, JSON.stringify(settings));
    vi.stubEnv("HINDSIGHT_CONFIG", config);
    vi.resetModules();
    const { resolveHostMemory } = await import("../src/upstream/coding-agents/src/core/host-client");
    const send = vi.spyOn(globalThis, "fetch");
    expect(resolveHostMemory("codex", dir)).toMatchObject({ disabled: true, client: null, cfg: { disabled: true } });
    expect(send).not.toHaveBeenCalled();
  },
);

it("passes the selected harness to conversation import and its retry command", () => {
  const dir = setup();
  const sessions = join(dir, ".codex", "sessions");
  const dist = join(dir, "dist");
  mkdirSync(sessions, { recursive: true });
  mkdirSync(dist);
  writeFileSync(
    join(sessions, "history.jsonl"),
    [
      { type: "session_meta", payload: { id: "import-session", cwd: process.cwd() } },
      {
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "remember import" }] },
      },
      {
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "remembered" }] },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n"),
  );
  const trace = join(dir, "import-args.json");
  writeFileSync(join(dist, "installer.js"), "runtime");
  writeFileSync(
    join(dist, "deepen.js"),
    `require('node:fs').writeFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2))); process.exit(1);`,
  );
  const log = vi.fn();
  expect(
    install(["install", "codex", "--import-conversations"], {
      home: dir,
      pkgRoot: dir,
      dist,
      interactive: false,
      nodeSqlite: () => true,
      log,
    }),
  ).toBe(0);
  const args = JSON.parse(readFileSync(trace, "utf8")) as string[];
  expect(args.slice(0, 4)).toEqual(["--harness", "codex", "--repo", process.cwd()]);
  const input = args[args.indexOf("--conversations") + 1];
  dirs.push(dirname(input));
  expect(JSON.parse(readFileSync(input, "utf8"))).toHaveLength(1);
  expect(log.mock.calls.map(([line]) => line).join("\n")).toContain('--harness "codex"');
});

vi.mock("../src/coding-agents/human-session.js", async (original) => {
  const actual = await original<typeof import("../src/coding-agents/human-session.js")>();
  return {
    ...actual,
    readHumanSession: () => ({ token: `mrh_${"a".repeat(32)}_${"b".repeat(64)}`, principal_id: "human-example" }),
  };
});
const directories: string[] = [];
const packageRoot = new URL("../src/upstream/coding-agents", import.meta.url).pathname;
function temporary(): string {
  const path = mkdtempSync(join(tmpdir(), "human-install-"));
  directories.push(path);
  return path;
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

it("stages native prebuilt dependency without npm lifecycle scripts or source-cache dependence", () => {
  const source = temporary();
  const staged = temporary();
  writeFileSync(join(source, "package.json"), "{}");
  stageNativeKeychain(packageRoot, source);
  stageNativeKeychain(source, staged);
  rmSync(source, { recursive: true, force: true });
  const result = execFileSync(
    process.execPath,
    [
      "-e",
      `
    const {Entry} = require(${JSON.stringify(join(staged, "node_modules/@napi-rs/keyring"))});
    if (typeof Entry !== 'function') process.exit(2);
    if (process.platform === 'linux') {
      try { new Entry('synthetic-test','synthetic-user',{linux:{store:'secret-service'}}).getPassword(); process.exit(3); }
      catch { process.stdout.write('secure-store-unavailable'); }
    }
  `,
    ],
    { encoding: "utf8", env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent-human-auth-test" } },
  );
  if (process.platform === "linux") expect(result).toBe("secure-store-unavailable");
});

it("bare updates stage native dependencies and preserve them when the next source lacks optional packages", () => {
  const home = temporary();
  const source = temporary();
  cpSync(join(packageRoot, "dist"), join(source, "dist"), { recursive: true });
  cpSync(join(packageRoot, "package.json"), join(source, "package.json"));
  stageNativeKeychain(packageRoot, source);
  vi.stubEnv("HINDSIGHT_ROUTER_CONFIG", "");
  const ctx = { home, pkgRoot: source, dist: join(source, "dist") };
  expect(install(["update"], ctx)).toBe(0);
  const staged = join(home, ".hindsight/coding-agents");
  const nextSource = temporary();
  cpSync(join(packageRoot, "dist"), join(nextSource, "dist"), { recursive: true });
  cpSync(join(packageRoot, "package.json"), join(nextSource, "package.json"));
  writeFileSync(join(nextSource, "dist/new-entry.js"), "updated runtime");
  expect(install(["update"], { ...ctx, pkgRoot: nextSource, dist: join(nextSource, "dist") })).toBe(0);
  rmSync(nextSource, { recursive: true });
  rmSync(source, { recursive: true });
  expect(readFileSync(join(staged, "dist/new-entry.js"), "utf8")).toBe("updated runtime");
  expect(
    execFileSync(
      process.execPath,
      [
        "-e",
        `
    const requireNative = require("node:module").createRequire(${JSON.stringify(join(staged, "package.json"))});
    if (typeof requireNative("@napi-rs/keyring").Entry !== "function") process.exit(1);
    if (typeof requireNative("fs-native-extensions").tryLock !== "function") process.exit(2);
    process.stdout.write("native-ready");
  `,
      ],
      { encoding: "utf8" },
    ),
  ).toBe("native-ready");
  expect(existsSync(join(home, ".codex"))).toBe(false);
});

it("installs human-mode Codex without a token environment name and keeps native runtime with staged installer", () => {
  const home = temporary();
  const configPath = join(home, "managed.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      routerUrl: "https://router.example.test",
      principals: {
        codex: {
          human: { credentialRef: "person" },
          writeBank: "private",
          mapPathToBank: { [process.cwd()]: "private" },
        },
      },
    }),
  );
  vi.stubEnv("HINDSIGHT_ROUTER_CONFIG", configPath);
  vi.stubEnv("HINDSIGHT_MCP_HARNESS", "codex");
  const messages: string[] = [];
  const ctx = {
    home,
    pkgRoot: packageRoot,
    dist: join(packageRoot, "dist"),
    log: (message: string) => messages.push(message),
  };
  expect(install(["install", "codex"], ctx)).toBe(0);
  const registration = readFileSync(join(home, ".codex/config.toml"), "utf8");
  expect(registration).toContain("HINDSIGHT_ROUTER_CONFIG");
  expect(registration).not.toContain("tokenEnv");
  expect(registration).not.toContain("mrh_");
  expect(messages.join()).not.toContain("human-example");
  const native = join(home, ".hindsight/coding-agents/node_modules/@napi-rs/keyring/index.js");
  expect(existsSync(native)).toBe(true);
  const staged = join(home, ".hindsight/coding-agents");
  expect(install(["install", "codex"], { ...ctx, pkgRoot: staged, dist: join(staged, "dist") })).toBe(0);
  expect(readFileSync(join(home, ".codex/config.toml"), "utf8")).toBe(registration);
  rmSync(configPath);
  expect(install(["uninstall", "codex"], { ...ctx, pkgRoot: staged, dist: join(staged, "dist") })).toBe(0);
  expect(readFileSync(join(home, ".codex/config.toml"), "utf8")).not.toContain("mcp_servers.hindsight");
  expect(existsSync(join(home, ".agents/skills/hindsight-coding-agent"))).toBe(false);
});

it("keeps native support through a staged application-to-human migration after source cache removal", () => {
  const home = temporary();
  const source = temporary();
  cpSync(join(packageRoot, "dist"), join(source, "dist"), { recursive: true });
  cpSync(join(packageRoot, "package.json"), join(source, "package.json"));
  stageNativeKeychain(packageRoot, source);
  authMigrationConfig(home, false);
  expect(install(["install", "codex"], { home, pkgRoot: source, dist: join(source, "dist") })).toBe(0);
  rmSync(source, { recursive: true, force: true });
  const staged = join(home, ".hindsight/coding-agents");
  const loadNative = () =>
    execFileSync(
      process.execPath,
      [
        "-e",
        `
    const requireNative = require("node:module").createRequire(${JSON.stringify(join(staged, "package.json"))});
    const { Entry } = requireNative("@napi-rs/keyring");
    if (typeof Entry !== "function") throw new Error("native module missing");
    process.stdout.write("native-ready");
  `,
      ],
      { encoding: "utf8" },
    );
  expect(loadNative()).toBe("native-ready");
  authMigrationConfig(home, true);
  expect(install(["install", "codex"], { home, pkgRoot: staged, dist: join(staged, "dist") })).toBe(0);
  expect(loadNative()).toBe("native-ready");
  const current = parseToml(readFileSync(join(home, ".codex/config.toml"), "utf8")).mcp_servers.hindsight;
  expect(current.env.HINDSIGHT_ROUTER_AUTH_MODE).toBe("human");
  expect(current.env_vars).not.toContain("OLD_CODEX_TOKEN");
});

it("fails before host changes for an older staged runtime without native support and explains recovery", () => {
  const home = temporary();
  authMigrationConfig(home, true);
  const staged = join(home, ".hindsight/coding-agents");
  cpSync(join(packageRoot, "dist"), join(staged, "dist"), { recursive: true });
  cpSync(join(packageRoot, "package.json"), join(staged, "package.json"));
  mkdirSync(join(home, ".codex"));
  const path = join(home, ".codex/config.toml");
  const previous = ownedCodexRegistration(home);
  writeFileSync(path, previous);
  const result = spawnSync(process.execPath, [join(staged, "dist/installer.js"), "install", "codex"], {
    env: { ...process.env, HOME: home },
    encoding: "utf8",
  });
  expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).toContain("reinstall from a verified package");
  expect(readFileSync(path, "utf8")).toBe(previous);
  expect(existsSync(`${path}.hindsight-backup`)).toBe(false);
  expect(existsSync(join(staged, "node_modules"))).toBe(false);
});

it("allows absent optional native packages without swallowing invalid package metadata", () => {
  const source = temporary();
  const staged = temporary();
  expect(stageNativeKeychain(source, staged, false)).toBe(false);
  const home = temporary();
  authMigrationConfig(home, false);
  cpSync(join(packageRoot, "dist"), join(source, "dist"), { recursive: true });
  cpSync(join(packageRoot, "package.json"), join(source, "package.json"));
  const log = vi.fn();
  expect(install(["install", "codex"], { home, pkgRoot: source, dist: join(source, "dist"), log })).toBe(0);
  expect(log.mock.calls.flat().join()).toContain("human login requires reinstalling from a verified package");
  expect(existsSync(join(home, ".hindsight/coding-agents/node_modules"))).toBe(false);
  const module = join(source, "node_modules/@napi-rs/keyring");
  mkdirSync(module, { recursive: true });
  writeFileSync(join(module, "package.json"), JSON.stringify({ version: "2.1.1", optionalDependencies: {} }));
  expect(stageNativeKeychain(source, staged, false)).toBe(false);
  writeFileSync(
    join(module, "package.json"),
    JSON.stringify({ version: "2.1.1", optionalDependencies: { "untrusted-module": "2.1.1" } }),
  );
  expect(() => stageNativeKeychain(source, staged, false)).toThrow("invalid keychain package");
  expect(existsSync(join(staged, "node_modules"))).toBe(false);
});

it("rejects missing native dependency before replacing managed runtime", () => {
  const staged = temporary();
  mkdirSync(join(staged, "node_modules/@napi-rs"), { recursive: true });
  writeFileSync(join(staged, "node_modules/@napi-rs/owned"), "original");
  expect(() => stageNativeKeychain(temporary(), staged)).toThrow();
  expect(readFileSync(join(staged, "node_modules/@napi-rs/owned"), "utf8")).toBe("original");
});

function authMigrationConfig(home: string, human: boolean): void {
  const path = join(home, "managed.json");
  writeFileSync(
    path,
    JSON.stringify({
      routerUrl: "https://router.example.test",
      principals: {
        codex: {
          ...(human ? { human: { credentialRef: "person" } } : { tokenEnv: "OLD_CODEX_TOKEN" }),
          writeBank: "private",
          mapPathToBank: { [process.cwd()]: "private" },
        },
      },
    }),
  );
  vi.stubEnv("HINDSIGHT_ROUTER_CONFIG", path);
  vi.stubEnv("HINDSIGHT_MCP_HARNESS", "codex");
  vi.stubEnv("OLD_CODEX_TOKEN", token);
}

it("removes the owned application binding on human migration and preserves user environment settings", () => {
  const home = temporary();
  authMigrationConfig(home, false);
  const ctx = { home, pkgRoot: packageRoot, dist: join(packageRoot, "dist") };
  expect(install(["install", "codex"], ctx)).toBe(0);
  const path = join(home, ".codex/config.toml");
  const old = readFileSync(path, "utf8");
  const previous = parseToml(old).mcp_servers.hindsight;
  expect(previous.env.HINDSIGHT_ROUTER_AUTH_MODE).toBe("persistent");
  expect(previous.env.HINDSIGHT_ROUTER_TOKEN_ENV).toBe("OLD_CODEX_TOKEN");
  writeFileSync(
    path,
    old.replace("env_vars = [", 'env_vars = ["USER_APPROVED_ENV", ') +
      `\nOLD_CODEX_TOKEN = ${JSON.stringify(token)}\nUSER_SETTING = "preserved"\n`,
  );
  authMigrationConfig(home, true);
  expect(install(["install", "codex"], ctx)).toBe(0);
  const current = readFileSync(path, "utf8");
  const installed = parseToml(current).mcp_servers.hindsight;
  expect(current).not.toContain("OLD_CODEX_TOKEN");
  expect(current).not.toContain(token);
  expect(installed.env).not.toHaveProperty("HINDSIGHT_ROUTER_TOKEN_ENV");
  expect(installed.env.HINDSIGHT_ROUTER_AUTH_MODE).toBe("human");
  expect(installed.env.USER_SETTING).toBe("preserved");
  expect(installed.env_vars).toContain("USER_APPROVED_ENV");
  expect(install(["install", "codex"], ctx)).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(current);
});

it("rejects ambiguous unmarked human migration before changes and preserves unknown user settings", () => {
  const home = temporary();
  authMigrationConfig(home, true);
  mkdirSync(join(home, ".codex"));
  const path = join(home, ".codex/config.toml");
  const old = `${ownedCodexRegistration(home)}env_vars = ["OLD_CODEX_TOKEN", "USER_APPROVED_ENV"]\n\n[mcp_servers.hindsight.env]\nUSER_SETTING = "preserved"\n`;
  writeFileSync(path, old);
  const log = vi.fn();
  expect(install(["install", "codex"], { home, pkgRoot: packageRoot, dist: join(packageRoot, "dist"), log })).toBe(1);
  expect(log.mock.calls.flat().join()).toContain("legacy credential bindings are unknown");
  expect(log.mock.calls.flat().join()).not.toContain(token);
  expect(readFileSync(path, "utf8")).toBe(old);
  expect(existsSync(join(home, ".hindsight"))).toBe(false);
  expect(existsSync(`${path}.hindsight-backup`)).toBe(false);
});

it.each([
  'env_vars = ["HINDSIGHT_LOG_FILE"]\n',
  'env_vars = [{ name = "HINDSIGHT_DIAG_FILE", source = "local" }]\n',
  `[mcp_servers.hindsight.env]\nHINDSIGHT_LOG_FILE = ${JSON.stringify(token)}\n`,
])("rejects reserved legacy credential bindings before writes %#", (environment) => {
  const home = temporary();
  authMigrationConfig(home, true);
  mkdirSync(join(home, ".codex"));
  const path = join(home, ".codex/config.toml");
  const old = ownedCodexRegistration(home) + environment;
  writeFileSync(path, old);
  const log = vi.fn();
  const ctx = { home, pkgRoot: packageRoot, dist: join(packageRoot, "dist"), log };
  expect(install(["install", "codex"], ctx)).toBe(1);
  expect(log.mock.calls.flat().join()).toContain("legacy credential bindings are unknown");
  expect(log.mock.calls.flat().join()).not.toContain(token);
  expect(readFileSync(path, "utf8")).toBe(old);
  expect(existsSync(join(home, ".hindsight"))).toBe(false);
  expect(existsSync(`${path}.hindsight-backup`)).toBe(false);
  writeFileSync(path, ownedCodexRegistration(home));
  expect(install(["install", "codex"], ctx)).toBe(0);
  const installed = parseToml(readFileSync(path, "utf8")).mcp_servers.hindsight;
  expect(installed.env_vars).toEqual(["HINDSIGHT_ROUTER_CONFIG"]);
  expect(installed.env).not.toHaveProperty("HINDSIGHT_LOG_FILE");
});

it("keeps ambiguous reserved legacy bindings unmarked through application reinstall", () => {
  const home = temporary();
  authMigrationConfig(home, false);
  mkdirSync(join(home, ".codex"));
  const path = join(home, ".codex/config.toml");
  writeFileSync(path, `${ownedCodexRegistration(home)}env_vars = ["HINDSIGHT_LOG_FILE"]\n`);
  const ctx = { home, pkgRoot: packageRoot, dist: join(packageRoot, "dist") };
  expect(install(["install", "codex"], ctx)).toBe(0);
  const previous = readFileSync(path, "utf8");
  expect(parseToml(previous).mcp_servers.hindsight.env).not.toHaveProperty("HINDSIGHT_ROUTER_AUTH_MODE");
  authMigrationConfig(home, true);
  expect(install(["install", "codex"], ctx)).toBe(1);
  expect(readFileSync(path, "utf8")).toBe(previous);
});

it.each([
  'HINDSIGHT_ROUTER_AUTH_MODE = "other"',
  'HINDSIGHT_ROUTER_AUTH_MODE = "persistent"\nHINDSIGHT_ROUTER_TOKEN_ENV = "HINDSIGHT_ROUTER_CONFIG"',
  'HINDSIGHT_ROUTER_AUTH_MODE = "persistent"\nHINDSIGHT_ROUTER_TOKEN_ENV = 42',
  'HINDSIGHT_ROUTER_AUTH_MODE = "human"\nHINDSIGHT_ROUTER_TOKEN_ENV = "OLD_CODEX_TOKEN"',
])("rejects invalid owned credential metadata %# before changes", (metadata) => {
  const home = temporary();
  authMigrationConfig(home, true);
  mkdirSync(join(home, ".codex"));
  const path = join(home, ".codex/config.toml");
  const old = `${ownedCodexRegistration(home)}\n[mcp_servers.hindsight.env]\n${metadata}\n`;
  writeFileSync(path, old);
  expect(install(["install", "codex"], { home, pkgRoot: packageRoot, dist: join(packageRoot, "dist") })).toBe(1);
  expect(readFileSync(path, "utf8")).toBe(old);
  expect(existsSync(join(home, ".hindsight"))).toBe(false);
});

it.each([undefined, "abc_"])("brands the packaged manual seed CLI for %s", (prefix) => {
  const dir = setup();
  const configPath = process.env.HINDSIGHT_ROUTER_CONFIG;
  if (!configPath) throw new Error("missing test managed config");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.principals["claude-code"].mapPathToBank[dir] = "A";
  writeFileSync(configPath, JSON.stringify({ ...config, toolPrefix: prefix }));
  execFileSync("tar", ["-xzf", codingAgentsPackage(), "-C", dir]);
  const seedPath = join(dir, "package/dist/hindsight-seed.js");
  const script = `
    const child = require("node:child_process");
    child.spawn = () => {
      const launched = new child.ChildProcess();
      queueMicrotask(() => launched.emit("spawn"));
      return launched;
    };
    require("node:module").syncBuiltinESMExports();
    process.argv = [process.execPath, ${JSON.stringify(seedPath)}, "seed", "--repo", ${JSON.stringify(dir)}];
    import(${JSON.stringify(seedPath)});
  `;
  const result = spawnSync(process.execPath, ["--input-type=commonjs", "-e", script], {
    env: { ...process.env, HOME: dir },
    cwd: dir,
    encoding: "utf8",
    timeout: 10000,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(`${prefix ? "abc" : "Hindsight"} background seed launched`);
  if (prefix) expect(result.stdout).not.toContain("Hindsight");
});
it.each([undefined, "abc_"])("brands MCP startup failure after configuration initializes for %s", (prefix) => {
  const dir = setup();
  const configPath = process.env.HINDSIGHT_ROUTER_CONFIG;
  if (!configPath) throw new Error("missing test managed config");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, toolPrefix: prefix }));
  execFileSync("tar", ["-xzf", codingAgentsPackage(), "-C", dir]);
  const serverPath = join(dir, "package/dist/mcp-server.js");
  const script = `
    process.stdin.on = () => { throw new Error("startup test failure"); };
    process.argv[1] = ${JSON.stringify(serverPath)};
    import(${JSON.stringify(serverPath)});
  `;
  const result = spawnSync(process.execPath, ["--input-type=commonjs", "-e", script], {
    env: { ...process.env, HOME: dir, HINDSIGHT_MCP_HARNESS: "codex", HINDSIGHT_DISABLED: "1" },
    cwd: dir,
    encoding: "utf8",
    timeout: 10000,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`${prefix ? "abc" : "hindsight"} mcp-server failed:`);
  expect(result.stderr).toContain("startup test failure");
});

function packagedGrok() {
  const dir = setup();
  execFileSync("tar", ["-xzf", codingAgentsPackage(), "-C", dir]);
  const configPath = join(dir, "grok-managed.json");
  const normalPath = join(dir, "grok-normal.json");
  const principal = {
    tokenEnv: "UPSTREAM_TEST_TOKEN",
    writeBank: "A",
    additionalReadBanks: ["B"],
    mapPathToBank: { [dir]: "A" },
  };
  const config = { routerUrl: "https://router.example.test", principals: { "grok-build": principal } };
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(normalPath, JSON.stringify({ autoInject: "reflect", autoSeed: false, retainSessions: false }));
  const requestsPath = join(dir, "grok-requests.json");
  const entry = join(dir, "package/dist/grok-hook.js");
  const launch = `
    const fs = require('node:fs');
    const Module = require('node:module');
    const nativeLoad = Module._load;
    Module._load = function(request, ...args) {
      if (request === '@napi-rs/keyring') return { Entry: class {
        getPassword() { return JSON.stringify({
          token: 'mrh_' + 'a'.repeat(32) + '_' + 'b'.repeat(64),
          principal_id: process.env.GROK_TEST_PRINCIPAL || 'human-first',
          expires_at: Math.floor(Date.now()/1000) + 300,
          routerUrl: 'https://router.example.test'
        }); }
      }};
      return Reflect.apply(nativeLoad, this, [request, ...args]);
    };
    const requests = [];
    globalThis.fetch = async (url) => {
      requests.push(String(url));
      if (String(url).includes('/banks/B/documents') && process.env.GROK_TEST_DENY_STATUS)
        return new Response('SECRET_ERROR_BODY', { status: Number(process.env.GROK_TEST_DENY_STATUS) });
      if (String(url).endsWith('/reflect'))
        return Response.json({ text: String(url).includes('/banks/B/') ? 'SECRET_READ_BANK_MARKER' : '' });
      return Response.json({ items: [], roots: [] });
    };
    process.on('exit', () => fs.writeFileSync(${JSON.stringify(requestsPath)}, JSON.stringify(requests)));
    import(process.env.GROK_TEST_SESSION_START ? ${JSON.stringify(join(dir, "package/dist/grok-sessionstart-hook.js"))} : ${JSON.stringify(entry)});
  `;
  const invoke = (tool: boolean, overrides: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(process.execPath, ["--input-type=commonjs", "-e", launch], {
      cwd: dir,
      input: JSON.stringify({
        cwd: dir,
        sessionId: "packaged-grok-session",
        ...(tool ? { hookEventName: "post_tool_use" } : { prompt: "Explain the recorded decisions" }),
      }),
      env: {
        ...process.env,
        HINDSIGHT_ROUTER_CONFIG: configPath,
        HINDSIGHT_CONFIG: normalPath,
        UPSTREAM_TEST_TOKEN: token,
        TMPDIR: dir,
        ...overrides,
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    return { ...result, requests: JSON.parse(readFileSync(requestsPath, "utf8")) as string[] };
  };
  return { dir, configPath, config, invoke };
}

it("the packaged Grok hook consumes aggregated context once after authorizing every contributing bank", () => {
  const { invoke } = packagedGrok();
  expect(invoke(false, { GROK_TEST_SESSION_START: "1" }).status).toBe(0);
  expect(invoke(false).status).toBe(0);
  const delivered = invoke(true);
  expect(delivered.status, delivered.stderr).toBe(0);
  expect(JSON.parse(delivered.stdout).hookSpecificOutput.additionalContext).toContain("SECRET_READ_BANK_MARKER");
  expect(delivered.requests).toEqual([
    "https://router.example.test/v1/default/banks/A/documents?limit=1",
    "https://router.example.test/v1/default/banks/B/documents?limit=1",
  ]);
  const next = invoke(true);
  expect(next.stdout).toBe("");
  expect(next.requests).toEqual([]);
}, 15_000);
it.each(["missing-token", "bank-remap", "read-bank-removal"])(
  "the packaged Grok hook refuses a %s handoff",
  (change) => {
    const { configPath, config, invoke } = packagedGrok();
    expect(invoke(false).status).toBe(0);
    if (change === "bank-remap")
      config.principals["grok-build"].mapPathToBank = Object.fromEntries(
        Object.keys(config.principals["grok-build"].mapPathToBank).map((path) => [path, "B"]),
      );
    if (change === "read-bank-removal") config.principals["grok-build"].additionalReadBanks = [];
    writeFileSync(configPath, JSON.stringify(config));
    const result = invoke(true, change === "missing-token" ? { UPSTREAM_TEST_TOKEN: "" } : {});
    expect(result.stdout).toBe("");
    expect(result.stdout + result.stderr).not.toContain("SECRET_READ_BANK_MARKER");
    expect(result.requests).toEqual([]);
    expect(result.status).toBe(change === "missing-token" ? 1 : 0);
  },
  15_000,
);
it.each([401, 403])(
  "the packaged Grok hook rejects additional-bank HTTP %s and discards the pending context",
  (status) => {
    const { invoke } = packagedGrok();
    expect(invoke(false).status).toBe(0);
    const denied = invoke(true, { GROK_TEST_DENY_STATUS: String(status) });
    expect(denied.status).toBe(1);
    expect(denied.stdout + denied.stderr).not.toContain("SECRET_READ_BANK_MARKER");
    expect(denied.stdout + denied.stderr).not.toContain("SECRET_ERROR_BODY");
    expect(denied.requests).toHaveLength(2);
    const next = invoke(true);
    expect(next.stdout).toBe("");
    expect(next.requests).toEqual([]);
  },
  15_000,
);
it("the packaged Grok hook rejects a changed effective human principal with the same credential reference", () => {
  const { configPath, config, invoke } = packagedGrok();
  const principal = config.principals["grok-build"] as Record<string, unknown>;
  delete principal.tokenEnv;
  principal.human = { credentialRef: "person" };
  writeFileSync(configPath, JSON.stringify(config));
  const seeded = invoke(false, { GROK_TEST_PRINCIPAL: "human-first" });
  expect(seeded.status, seeded.stderr).toBe(0);
  const changed = invoke(true, { GROK_TEST_PRINCIPAL: "human-second" });
  expect(changed.status, changed.stderr).toBe(0);
  expect(changed.stdout).toBe("");
  expect(changed.requests).toEqual([]);
}, 15_000);

it.each([
  ["codex-hook.js", "denied"],
  ["codex-hook.js", "unexpected"],
  ["codex-sessionstart-hook.js", "denied"],
  ["codex-sessionstart-hook.js", "unexpected"],
])("the packaged %s observes %s rejection without leaking diagnostics", (entrypoint, kind) => {
  const dir = setup();
  execFileSync("tar", ["-xzf", codingAgentsPackage(), "-C", dir]);
  const normalPath = join(dir, "normal.json");
  writeFileSync(normalPath, JSON.stringify({ autoSeed: false, retainSessions: false }));
  const entry = join(dir, "package/dist", entrypoint);
  const launch = `
    const originalParse = JSON.parse;
    JSON.parse = function (...args) {
      const value = originalParse(...args);
      if (process.env.HOOK_FAILURE_KIND === 'unexpected' && value?.session_id === 'failure-test')
        Object.defineProperty(value, 'cwd', { get() {
          throw new Error('SECRET_REJECTION_TOKEN=' + 'x'.repeat(10000));
        }});
      return value;
    };
    globalThis.fetch = async () => new Response('SECRET_403_BODY', { status: 403 });
    import(${JSON.stringify(entry)});
  `;
  const result = spawnSync(process.execPath, ["--input-type=commonjs", "-e", launch], {
    cwd: dir,
    input: JSON.stringify({ cwd: dir, session_id: "failure-test", prompt: "TRIGGER_REJECTION" }),
    env: { ...process.env, HINDSIGHT_CONFIG: normalPath, HOOK_FAILURE_KIND: kind, TMPDIR: dir, HOME: dir },
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("[memory-router] Hook failed; memory context unavailable.\n");
});

it("the packaged manual seed command reports an unavailable executable without claiming seeding", () => {
  const dir = setup();
  execFileSync("tar", ["-xzf", codingAgentsPackage(), "-C", dir]);
  const result = spawnSync(
    process.execPath,
    [join(dir, "package/dist/hindsight-seed.js"), "seed", "--repo", process.cwd()],
    {
      env: { ...process.env, PATH: dir },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("Background seed launch failed.\n");
  expect(result.stderr).toBe("[memory-router] Background seed launch failed.\n");
});

it("session-start does not claim learning after seed launch fails", async () => {
  const dir = setup();
  const output = await buildSessionStartContext({
    cwd: dir,
    bankId: "A",
    harness: "codex",
    cfg: resolveConfig({ autoSeed: true, codebaseSurvey: false, gitIngest: "none" }),
    client: {
      listDocumentIds: async () => new Set<string>(),
      listPages: async () => ({ items: [] }),
    },
    hasGit: () => true,
    startSeed: async () => false,
  });
  expect(output.systemMessage).toContain("Background seed launch failed.");
  expect(output.systemMessage).not.toContain("is learning");
});
