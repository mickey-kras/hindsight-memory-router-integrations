import type { RouterClient } from "./authenticated-client-factory.js";
import { formatRecallItem, type RecallItem, recallItemText } from "./recall-item.js";
import { isAuthorizationError, isTransientRequestError } from "./request-error.js";
import { type RouterHttpFailure, routerHttpFailure } from "./router-http-failure.js";
import { BankScopeDeniedError, isUnsafeResponseError, RouterRequestError } from "./router-transport.js";

export type { RecallItem } from "./recall-item.js";

export interface CoordinatedRecallRequest {
  query: string;
  banks: readonly string[];
  timeoutMs: number;
  maxTokens?: number;
  budget?: "low" | "mid" | "high";
  types?: string[];
  preferObservations?: boolean;
  /** Names the operation in authorization errors. Defaults to recall. */
  operation?: ReadOperation;
  /**
   * Read one bank at a time, in the order of `banks`, and stop at the first bank that gives results.
   * All banks share the deadline. Banks after the first answer get no request.
   */
  firstAnswer?: boolean;
}

export type ReadOperation = "recall" | "reflect";

/** Why a bank gave no read result. A fixed class only: never a response body or server error text. */
export type ReadFailureReason = "timeout" | "rate-limited" | "unavailable" | "denied" | "not asked";

export interface ReadFailure {
  bank: string;
  reason: ReadFailureReason;
  routerFailure?: RouterHttpFailure;
}

export interface CoordinatedRecallResult {
  results: RecallItem[];
  partial: boolean;
  failedBanks: string[];
  /** One entry for each bank in `failedBanks`, in the same order. */
  failures: ReadFailure[];
  /** Banks whose response the router withheld under its content policy. Their content is never returned. */
  blockedBanks: string[];
}

/**
 * The fixed text that tells a person or an agent that the router withheld a response.
 * It contains bank names only, never response content.
 */
export function withheldNotice(operation: ReadOperation, banks: readonly string[]): string {
  const names = `${banks.length === 1 ? "bank" : "banks"} ${banks.join(", ")}`;
  return operation === "reflect"
    ? `Reflect answer from ${names} was withheld by the router's content policy. This is not an empty answer.`
    : `Memory from ${names} was withheld by the router's content policy. This is not an empty result.`;
}

export class RecallAuthorizationError extends Error {
  readonly statusCode = 403;
  readonly bank: string;
  readonly operation: ReadOperation;
  constructor(
    bank: string,
    operation: ReadOperation = "recall",
    readonly routerFailure?: RouterHttpFailure,
  ) {
    super(`${operation} authorization denied for bank ${bank}`);
    this.name = "RecallAuthorizationError";
    this.bank = bank;
    this.operation = operation;
  }
}

function timeoutAfter(
  ms: number,
  controller: AbortController,
  onTimeout: () => RouterRequestError | undefined,
): {
  promise: Promise<never>;
  timer: ReturnType<typeof setTimeout>;
} {
  let rejectTimeout!: (reason: Error) => void;
  const promise = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  const timer = setTimeout(() => {
    const failure = onTimeout() ?? new DOMException(`recall timed out after ${ms}ms`, "TimeoutError");
    controller.abort();
    rejectTimeout(failure);
  }, ms);
  return { promise, timer };
}

function estimateTokens(item: RecallItem): number {
  const characters = Math.max(JSON.stringify({ results: [item] }, null, 2).length, formatRecallItem(item).length + 2);
  return Math.max(1, Math.ceil(characters / 4));
}

interface BankRecallResult {
  bank: string;
  results: RecallItem[];
  blocked: boolean;
}

interface BankItem {
  bank: string;
  item: RecallItem;
}

function validateRecallResults(response: unknown): { results: RecallItem[]; blocked: boolean } {
  if (typeof response !== "object" || response === null || Array.isArray(response)) {
    throw new RouterRequestError(502);
  }
  // Only the boolean true marks a blocked response. A blocked response never supplies results.
  if ("blocked" in response && response.blocked === true) return { results: [], blocked: true };
  return { results: validateResultItems(response), blocked: false };
}

function validateResultItems(response: object): RecallItem[] {
  const results: unknown = "results" in response ? response.results : undefined;
  if (results === undefined) return [];
  if (
    !Array.isArray(results) ||
    !results.every(
      (item: unknown): item is RecallItem => typeof item === "object" && item !== null && !Array.isArray(item),
    )
  ) {
    throw new RouterRequestError(502);
  }
  return results;
}

// Called only for failures that skip a bank: a bank-scoped denial or a transient request error.
function failureReason(error: unknown): ReadFailureReason {
  if (error instanceof BankScopeDeniedError) return "denied";
  if (error instanceof DOMException) return error.name === "NetworkError" ? "unavailable" : "timeout";
  const status = (error as { statusCode?: unknown })?.statusCode;
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rate-limited";
  return "unavailable";
}

interface BankOutcomes {
  failedBanks: string[];
  failures: ReadFailure[];
  blockedBanks: string[];
  deniedBanks: string[];
}

// A bank-scoped denial skips only that bank. Any other authorization failure discards every result.
// A response that the router blocked skips only that bank and is reported apart from failures.
function mergeSettledResults(
  settled: PromiseSettledResult<BankRecallResult>[],
  banks: readonly string[],
  operation: ReadOperation,
  notAsked: ReadonlySet<string>,
): { merged: BankItem[]; failedBanks: string[]; failures: ReadFailure[]; blockedBanks: string[] } {
  const outcomes: BankOutcomes = { failedBanks: [], failures: [], blockedBanks: [], deniedBanks: [] };
  const representatives = new Map<string, BankItem>();
  settled.forEach((outcome, index) => {
    const bank = banks[index];
    if (outcome.status === "rejected") {
      recordRejectedBank(outcome.reason, bank, operation, notAsked, outcomes);
    } else if (outcome.value.blocked) {
      outcomes.blockedBanks.push(bank);
    } else {
      keepRepresentatives(representatives, bank, outcome.value.results);
    }
  });
  const { failedBanks, failures, blockedBanks, deniedBanks } = outcomes;
  if (deniedBanks.length === banks.length)
    throw new RecallAuthorizationError(deniedBanks[0], operation, failures[0]?.routerFailure);
  return { merged: [...representatives.values()], failedBanks, failures, blockedBanks };
}

// Records a bank that the read skips, or throws when its failure ends the read.
function recordRejectedBank(
  reason: unknown,
  bank: string,
  operation: ReadOperation,
  notAsked: ReadonlySet<string>,
  outcomes: BankOutcomes,
): void {
  const failure = operation === "reflect" ? routerHttpFailure(reason) : undefined;
  const details = failure ? { routerFailure: failure } : {};
  if (reason instanceof BankScopeDeniedError) {
    outcomes.deniedBanks.push(bank);
    outcomes.failedBanks.push(bank);
    outcomes.failures.push({ bank, reason: "denied", ...details });
    return;
  }
  if (isAuthorizationError(reason)) throw new RecallAuthorizationError(bank, operation, failure);
  if (isUnsafeResponseError(reason)) {
    outcomes.blockedBanks.push(bank);
    return;
  }
  if (!isTransientRequestError(reason)) throw reason;
  outcomes.failedBanks.push(bank);
  outcomes.failures.push({ bank, reason: notAsked.has(bank) ? "not asked" : failureReason(reason), ...details });
}

function keepRepresentatives(
  representatives: Map<string, BankItem>,
  bank: string,
  results: BankRecallResult["results"],
): void {
  for (const item of results) {
    const key = recallItemText(item);
    const candidate = { bank, item };
    const previous = representatives.get(key);
    if (!previous || compareBankItems(candidate, previous) < 0) {
      representatives.set(key, candidate);
    }
  }
}

// A failure that mergeSettledResults skips lets the next bank answer. Any other failure ends the read.
function skipsBank(reason: unknown): boolean {
  if (reason instanceof BankScopeDeniedError || isUnsafeResponseError(reason)) return true;
  return !isAuthorizationError(reason) && isTransientRequestError(reason);
}

// Concurrent reflects on a router with one model slot share that slot, so none of them finishes (#510).
// A bank that gets no request counts as an empty answer: it is neither failed nor blocked.
async function readUntilFirstAnswer(
  banks: readonly string[],
  readBank: (bank: string) => Promise<BankRecallResult>,
): Promise<PromiseSettledResult<BankRecallResult>[]> {
  const settled: PromiseSettledResult<BankRecallResult>[] = [];
  let done = false;
  for (const bank of banks) {
    if (done) {
      settled.push({ status: "fulfilled", value: { bank, results: [], blocked: false } });
      continue;
    }
    const [outcome] = await Promise.allSettled([readBank(bank)]);
    settled.push(outcome);
    done =
      outcome.status === "fulfilled"
        ? !outcome.value.blocked && outcome.value.results.length > 0
        : !skipsBank(outcome.reason);
  }
  return settled;
}

function compareBankItems(a: BankItem, b: BankItem): number {
  const scoreA = typeof a.item.score === "number" ? a.item.score : Number.NEGATIVE_INFINITY;
  const scoreB = typeof b.item.score === "number" ? b.item.score : Number.NEGATIVE_INFINITY;
  if (scoreA !== scoreB) return scoreB - scoreA;
  if (a.bank !== b.bank) return a.bank < b.bank ? -1 : 1;
  const contentA = recallItemText(a.item);
  const contentB = recallItemText(b.item);
  if (contentA === contentB) return 0;
  return contentA < contentB ? -1 : 1;
}

function trimToTokenBudget(items: RecallItem[], maxTokens: number | undefined): RecallItem[] {
  if (maxTokens === undefined) return items;
  const kept: RecallItem[] = [];
  let spent = 0;
  for (const item of items) {
    const tokens = estimateTokens(item);
    if (spent + tokens <= maxTokens) {
      spent += tokens;
      kept.push(item);
    }
  }
  return kept;
}

export class RecallCoordinator {
  async recall(client: RouterClient, request: CoordinatedRecallRequest): Promise<CoordinatedRecallResult> {
    const banks = request.banks;
    if (banks.length === 0) {
      return { results: [], partial: false, failedBanks: [], failures: [], blockedBanks: [] };
    }
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0) {
      throw new RangeError("recall timeout must be a positive integer");
    }
    if (request.maxTokens !== undefined && (!Number.isSafeInteger(request.maxTokens) || request.maxTokens <= 0)) {
      throw new RangeError("recall token budget must be a positive integer");
    }
    const deadline = Date.now() + request.timeoutMs;
    const perBankTokens = request.maxTokens ? Math.max(1, Math.floor(request.maxTokens / banks.length)) : undefined;

    // Banks that the deadline reached before their request was sent.
    const notAsked = new Set<string>();
    let deadlineExpired = false;
    const readBank = async (bank: string): Promise<BankRecallResult> => {
      const remaining = deadline - Date.now();
      if (deadlineExpired || remaining <= 0) {
        notAsked.add(bank);
        throw new DOMException(`recall timed out after ${request.timeoutMs}ms`, "TimeoutError");
      }
      const controller = new AbortController();
      let responseFailure: RouterRequestError | undefined;
      const onHttpFailure = (error: RouterRequestError): void => {
        responseFailure = error;
      };
      const timeout = timeoutAfter(remaining, controller, () => {
        deadlineExpired = true;
        return responseFailure;
      });
      try {
        const call = client.recall(bank, request.query, {
          maxTokens: perBankTokens,
          budget: request.budget,
          types: request.types,
          preferObservations: request.preferObservations,
          signal: controller.signal,
          ...(request.operation === "reflect" ? { onHttpFailure } : {}),
        });
        const response = await Promise.race([call, timeout.promise]);
        return { bank, ...validateRecallResults(response) };
      } finally {
        clearTimeout(timeout.timer);
      }
    };

    const settled = request.firstAnswer
      ? await readUntilFirstAnswer(banks, readBank)
      : await Promise.allSettled(banks.map(readBank));

    const { merged, failedBanks, failures, blockedBanks } = mergeSettledResults(
      settled,
      banks,
      request.operation ?? "recall",
      notAsked,
    );

    merged.sort(compareBankItems);

    const results = trimToTokenBudget(
      merged.map((entry) => entry.item),
      request.maxTokens,
    );

    return { results, partial: failedBanks.length > 0, failedBanks, failures, blockedBanks };
  }
}
