import { visibleBanks } from "./bank-access.js";
import { RecallCoordinator, type RecallItem } from "./recall-coordinator.js";
import type { RouterTransport } from "./router-transport.js";

export async function readAcrossBanks(
  transport: RouterTransport,
  operation: "recall" | "reflect",
  body: Record<string, unknown>,
  options: { timeoutMs: number; maxTokens: number; signal?: AbortSignal },
) {
  const suffix = operation === "recall" ? "/memories/recall" : "/reflect";
  const query = typeof body.query === "string" ? body.query : "";
  // Additional read banks need memory.recall but not memory.reflect, so reflect skips a read bank
  // that denies it. The write bank must allow both.
  const writeBank = transport.access.writeBank;
  return new RecallCoordinator().recall(
    {
      retain: async () => {
        throw new Error("read-only execution");
      },
      async recall(bank, _query, request) {
        const response = await transport.request(
          transport.bankUrl(bank, suffix),
          {
            method: "POST",
            signal:
              options.signal && request?.signal
                ? AbortSignal.any([options.signal, request.signal])
                : (options.signal ?? request?.signal),
            body: JSON.stringify({ ...body, max_tokens: request?.maxTokens }),
          },
          {
            bankScopedForbidden: operation === "reflect" && bank !== writeBank,
            onHttpFailure: request?.onHttpFailure,
          },
        );
        const data = (await response.json()) as {
          text?: string;
          results?: RecallItem[];
          blocked?: unknown;
        };
        if (operation === "reflect") {
          return { results: data.text ? [{ text: data.text }] : [] };
        }
        return { results: data.results, blocked: data.blocked };
      },
    },
    {
      banks: visibleBanks(transport.access),
      query,
      timeoutMs: options.timeoutMs,
      maxTokens: options.maxTokens,
      operation,
      // Reflect runs a model on each bank. Ask the banks in order and stop at the first answer (#510).
      firstAnswer: operation === "reflect",
    },
  );
}
