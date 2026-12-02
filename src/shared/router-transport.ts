import { createHash } from "node:crypto";
import { AccessDeniedError, type BankAccess, classifyOperation, requireBank, visibleBanks } from "./bank-access.js";
import { TOKEN_FORMAT_PATTERN } from "./patterns.js";
import {
  type RouterErrorCode,
  type RouterHttpFailure,
  safeRouterErrorCode,
  UNSAFE_RESPONSE_CODE,
} from "./router-http-failure.js";
import { validateRouterUrl } from "./router-url.js";

export { UNSAFE_RESPONSE_CODE } from "./router-http-failure.js";

export class RouterRequestError extends Error {
  constructor(
    readonly statusCode: number,
    readonly retryAfterMs = 0,
    /** Set only for a known router error code. The message and other body fields stay hidden. */
    readonly code?: RouterErrorCode,
    readonly routerFailure?: RouterHttpFailure,
  ) {
    super(`memory request failed (${statusCode})`);
    this.name = "RouterRequestError";
  }
}

export function isUnsafeResponseError(error: unknown): boolean {
  return error instanceof RouterRequestError && error.statusCode === 502 && error.code === UNSAFE_RESPONSE_CODE;
}

const MAX_ERROR_CODE_BYTES = 1024;
const ERROR_CODE_READ_MS = 2000;

/**
 * Reads a bounded error body and returns only an allowlisted code.
 * All other body content is discarded, so error text never reaches a caller or a log.
 * A slow, oversized or malformed body gives no code. The caller still reports the HTTP status.
 */
async function readRouterErrorCode(
  response: Response,
  signal: AbortSignal | null | undefined,
): Promise<RouterErrorCode | undefined> {
  if (!response.body) return undefined;
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  // Non-JSON gateways may stream indefinitely. The legacy 502 safety-code path also accepts
  // unlabelled JSON, so keep probing those bodies within the original deadline.
  if (response.status !== 502 && mediaType !== "application/json") {
    void response.body.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body.getReader();
  const deadline = AbortSignal.timeout(ERROR_CODE_READ_MS);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const stopped = new Promise<never>((_, reject) => {
    stop.addEventListener("abort", () => reject(stop.reason), { once: true });
  });
  stopped.catch(() => undefined);
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    stop.throwIfAborted();
    while (true) {
      const part = await Promise.race([reader.read(), stopped]);
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_ERROR_CODE_BYTES) return undefined;
      text += decoder.decode(part.value, { stream: true });
    }
    const data: unknown = JSON.parse(text + decoder.decode());
    const code = data !== null && typeof data === "object" && "error" in data ? data.error : undefined;
    return code === UNSAFE_RESPONSE_CODE && response.status !== 502 ? undefined : safeRouterErrorCode(code);
  } catch {
    return undefined;
  } finally {
    // Observe cleanup failures without waiting for an underlying source to finish.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * A 403 for one bank's operation scope, such as `memory.reflect` missing on an additional read bank.
 * Unlike `AccessDeniedError`, it does not block the credential for later requests.
 */
export class BankScopeDeniedError extends Error {
  readonly statusCode = 403;
  constructor() {
    super("memory access denied");
    this.name = "BankScopeDeniedError";
  }
}

export function boundedRetryAfterMs(header: string | null | undefined): number {
  if (!header?.trim()) return 0;
  const value = header.trim();
  const delay = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.min(60_000, Math.max(0, delay)) : 0;
}

const ROUTING_KEYS = ["bankId", "bank_id", "bank_ids"];

function assertAuthorizedUrl(url: string, method: string, baseUrl: string, access: BankAccess): boolean {
  const listing = url === `${baseUrl}/v1/default/banks` && method === "GET";
  if (listing || ([`${baseUrl}/version`, `${baseUrl}/v1/version`].includes(url) && method === "GET")) {
    return listing;
  }
  const prefix = `${baseUrl}/v1/default/banks/`;
  if (!url.startsWith(prefix)) throw new AccessDeniedError();
  const path = url.slice(prefix.length).split("?")[0];
  const split = path.indexOf("/");
  const bank = decodeURIComponent(split < 0 ? path : path.slice(0, split));
  const suffix = split < 0 ? "" : path.slice(split);
  requireBank(access, bank, classifyOperation(method, suffix));
  return false;
}

async function filterVisibleBanks(response: Response, access: BankAccess): Promise<Response> {
  const data = (await response.json()) as { banks?: unknown };
  if (!Array.isArray(data.banks)) throw new RouterRequestError(502);
  const allowed = new Set(visibleBanks(access));
  const banks = data.banks.filter(
    (bank: unknown) =>
      bank !== null && typeof bank === "object" && allowed.has((bank as { bank_id?: string }).bank_id ?? ""),
  );
  return Response.json({ banks, total: banks.length });
}

function assertSafeRequest(url: string, body: RequestInit["body"]): URL {
  // Inspect the original path before URL parsing can normalize traversal segments.
  // Escapes in search text are data, not path separators or bank-routing instructions.
  const rawPath = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(url)?.[1] ?? "";
  if (url.includes("#") || /\\/.test(rawPath) || /%(?:2e|2f|5c|25)/i.test(rawPath) || /\/\.\.?(?:\/|$)/.test(rawPath)) {
    throw new AccessDeniedError();
  }
  const parsed = new URL(url);
  if (ROUTING_KEYS.some((key) => parsed.searchParams.has(key))) throw new AccessDeniedError();
  if (typeof body === "string") {
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(body);
    } catch {
      throw new AccessDeniedError();
    }
    if (parsedBody && typeof parsedBody === "object" && ROUTING_KEYS.some((key) => Object.hasOwn(parsedBody, key))) {
      throw new AccessDeniedError();
    }
  }
  if (parsed.username || parsed.password) throw new AccessDeniedError();
  return parsed;
}

/**
 * Waits for work, but rejects as soon as the caller aborts. The work keeps running, so a token
 * rotation that already started still persists its result for later requests.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");

// Preserve the host's proxy dispatcher while letting AbortSignal own deadlines beyond 300s.
function signalOnlyDispatcher(): unknown {
  // Headers initializes Node's otherwise lazy global dispatcher.
  Reflect.get(globalThis, "Headers");
  const d = (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER] as
    | { compose?: (interceptor: unknown) => unknown }
    | undefined;
  if (typeof d?.compose !== "function") return undefined; // Node 18's undici predates compose()
  type Dispatch = (opts: Record<string, unknown>, handler: unknown) => boolean;
  return d.compose(
    (dispatch: Dispatch) => (opts: Record<string, unknown>, handler: unknown) =>
      dispatch({ ...opts, headersTimeout: 0, bodyTimeout: 0 }, handler),
  );
}

async function httpFailure(
  response: Response,
  signal: AbortSignal | null | undefined,
  onHttpFailure: ((error: RouterRequestError) => void) | undefined,
): Promise<RouterRequestError> {
  const { status } = response;
  const retryAfterMs = status === 429 ? boundedRetryAfterMs(response.headers.get("retry-after")) : 0;
  onHttpFailure?.(new RouterRequestError(status, retryAfterMs, undefined, { status }));
  const errorCode = await readRouterErrorCode(response, signal);
  const routerFailure: RouterHttpFailure = { status, ...(errorCode ? { errorCode } : {}) };
  // Once 502 headers arrive, a deadline on the optional body only drops the code.
  // An explicit caller cancellation still takes precedence on the unsafe-response path.
  if (status === 502 && signal?.aborted) {
    const reason: unknown = signal.reason;
    if (!(reason instanceof DOMException) || reason.name !== "TimeoutError") signal.throwIfAborted();
  }
  return new RouterRequestError(status, retryAfterMs, errorCode, routerFailure);
}

export class RouterTransport {
  readonly baseUrl: string;
  readonly access: BankAccess;
  readonly #token: () => string | undefined;
  readonly #send: typeof fetch;
  readonly #principalId?: string | (() => string);
  readonly #tokenPattern: RegExp;
  readonly #unauthorizedError: () => AccessDeniedError;
  readonly #prepare?: () => Promise<string>;
  #deniedToken: string | undefined;
  #deniedError: AccessDeniedError | undefined;

  constructor(options: {
    routerUrl: string;
    access: BankAccess;
    token: () => string | undefined;
    principalId?: string | (() => string);
    tokenPattern?: RegExp;
    unauthorizedError?: () => AccessDeniedError;
    /** Supplies the request token instead of `token`, for example after renewing an expiring session. */
    prepare?: () => Promise<string>;
    fetch?: typeof fetch;
  }) {
    this.baseUrl = validateRouterUrl(options.routerUrl);
    const url = new URL(this.baseUrl);
    if (url.search || url.hash) throw new AccessDeniedError();
    this.access = Object.freeze({
      writeBank: options.access.writeBank,
      additionalReadBanks: Object.freeze([...options.access.additionalReadBanks]),
    });
    visibleBanks(this.access);
    this.#principalId = options.principalId;
    this.#tokenPattern = options.tokenPattern ?? TOKEN_FORMAT_PATTERN;
    this.#unauthorizedError = options.unauthorizedError ?? (() => new AccessDeniedError());
    this.#token = options.token;
    this.#prepare = options.prepare;
    this.#send = options.fetch ?? ((input, init) => fetch(input, init));
    this.credential();
  }

  hasCredentials(): boolean {
    try {
      this.credential();
      return true;
    } catch {
      return false;
    }
  }

  assertAuthorized(): void {
    this.credential();
  }

  authorizationIdentity(): string {
    // Refresh human-session identity before binding a private context handoff.
    this.credential();
    const principal = typeof this.#principalId === "function" ? this.#principalId() : this.#principalId;
    if (!principal) throw new AccessDeniedError();
    return createHash("sha256").update(principal).digest("hex");
  }

  private credential(prepared?: string): string {
    const token = prepared ?? this.#token();
    if (!token || !this.#tokenPattern.test(token)) throw new AccessDeniedError();
    if (this.#deniedToken === token) throw this.#deniedError ?? new AccessDeniedError();
    if (this.#deniedToken !== undefined) {
      this.#deniedToken = undefined;
      this.#deniedError = undefined;
    }
    return token;
  }

  bankUrl(bank: string, suffix = ""): string {
    requireBank(this.access, bank, "read");
    return `${this.baseUrl}/v1/default/banks/${encodeURIComponent(bank)}${suffix}`;
  }

  /**
   * `bankScopedForbidden` treats a 403 as a missing scope on this bank only. A 401, and a 403
   * without the flag, still block the credential.
   */
  async request(
    url: string,
    init: RequestInit = {},
    options: { bankScopedForbidden?: boolean; onHttpFailure?: (error: RouterRequestError) => void } = {},
  ): Promise<Response> {
    // Only human sessions renew; application requests keep their synchronous start.
    const token = this.credential(this.#prepare ? await untilAborted(this.#prepare(), init.signal) : undefined);
    const method = init.method ?? "GET";
    // Validate before URL normalization can erase dot segments or backslashes.
    assertSafeRequest(url, init.body);
    const listing = assertAuthorizedUrl(url, method, this.baseUrl, this.access);
    const response = await this.send(url, init, token);
    if (response.status === 401 || response.status === 403) {
      throw this.#denial(response, token, options.bankScopedForbidden);
    }
    // Never expose server error bodies, which may echo credentials or bank existence.
    if (!response.ok && (response.status !== 404 || method !== "GET")) {
      throw await httpFailure(response, init.signal, options.onHttpFailure);
    }
    if (listing && response.ok) {
      return filterVisibleBanks(response, this.access);
    }
    if (response.status === 404) {
      response.body?.cancel().catch(() => undefined);
      return new Response(null, { status: 404 });
    }
    return response;
  }

  // Denials decide authorization immediately. Waiting on a diagnostic body can lose to a
  // caller's deadline and turn a denial into a retryable timeout.
  #denial(response: Response, token: string, bankScopedForbidden: boolean | undefined): Error {
    response.body?.cancel().catch(() => undefined);
    const routerFailure = { status: response.status };
    if (response.status === 403 && bankScopedForbidden) {
      return Object.assign(new BankScopeDeniedError(), { routerFailure });
    }
    const denial = response.status === 401 ? this.#unauthorizedError() : new AccessDeniedError();
    this.#deniedToken = token;
    this.#deniedError = Object.assign(denial, { routerFailure });
    return denial;
  }

  private async send(url: string, init: RequestInit, token: string): Promise<Response> {
    try {
      init.signal?.throwIfAborted();
      const signal = init.signal ?? AbortSignal.timeout(15_000);
      const dispatcher = signalOnlyDispatcher();
      return await this.#send(url, {
        ...init,
        ...(dispatcher ? { dispatcher } : {}),
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "Accept-Encoding": "identity",
          Authorization: `Bearer ${token}`,
          ...(this.#principalId
            ? {
                "x-memory-router-agent":
                  typeof this.#principalId === "string" ? this.#principalId : this.#principalId(),
              }
            : {}),
        },
        signal,
      } as RequestInit);
    } catch (error) {
      init.signal?.throwIfAborted();
      // Log only the error class (TypeError/TimeoutError/AbortError/...), never the message:
      // fetch messages can embed the URL or token. Undifferentiated 503s otherwise hide
      // DNS/TLS/timeout anomalies from local logs.
      process.stderr.write(`memory request failed: ${error instanceof Error ? error.name : typeof error}\n`);
      throw new RouterRequestError(503);
    }
  }
}
