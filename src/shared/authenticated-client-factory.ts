import { AccessDeniedError } from "./bank-access.js";
import type { PrincipalCredentials } from "./principal-credential-resolver.js";
import { type RouterRequestError, RouterTransport } from "./router-transport.js";

export const AGENT_HEADER = "x-memory-router-agent";

export { RouterUrlError, validateRouterUrl } from "./router-url.js";

import { validateRouterUrl } from "./router-url.js";

export interface RouterClient {
  retain(
    bankId: string,
    content: string,
    options?: {
      documentId?: string;
      context?: string;
      metadata?: Record<string, string>;
      tags?: string[];
      updateMode?: "replace" | "append";
      operationId?: string;
      async?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<unknown>;
  recall(
    bankId: string,
    query: string,
    options?: {
      maxTokens?: number;
      budget?: "low" | "mid" | "high";
      types?: string[];
      preferObservations?: boolean;
      signal?: AbortSignal;
      /** Observe HTTP failure headers before the transport attempts to read the optional error code. */
      onHttpFailure?: (error: RouterRequestError) => void;
    },
  ): Promise<{ results?: unknown[]; blocked?: unknown }>;
}

export type ClientConstructor = (options: {
  baseUrl: string;
  apiKey: string;
  userAgent: string;
  headers: Record<string, string>;
}) => RouterClient;

export class AuthenticatedClientFactory {
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly construct?: ClientConstructor;
  private readonly cache = new Map<string, { token: string; client: RouterClient }>();
  private readonly transportCache = new Map<string, { token: string; transport: RouterTransport }>();

  constructor(options: {
    routerUrl: unknown;
    userAgent: string;
    construct?: ClientConstructor;
  }) {
    this.baseUrl = validateRouterUrl(options.routerUrl);
    this.userAgent = options.userAgent;
    this.construct = options.construct;
  }

  forAgent(credentials: PrincipalCredentials): RouterClient {
    const cached = this.cache.get(credentials.principalId);
    if (cached?.token === credentials.token) {
      return cached.client;
    }
    const client = this.construct
      ? this.construct({
          baseUrl: this.baseUrl,
          apiKey: credentials.token,
          userAgent: this.userAgent,
          headers: { [AGENT_HEADER]: credentials.principalId },
        })
      : this.createClient(credentials);
    this.cache.set(credentials.principalId, {
      token: credentials.token,
      client,
    });
    return client;
  }
  transportFor(credentials: PrincipalCredentials): RouterTransport {
    if (!credentials.access) throw new AccessDeniedError();
    const cached = this.transportCache.get(credentials.principalId);
    if (cached?.token === credentials.token) return cached.transport;
    const transport = this.createTransport(credentials);
    this.transportCache.set(credentials.principalId, {
      token: credentials.token,
      transport,
    });
    return transport;
  }

  // Only an eligible durable gate owner may use this isolated client. Publish its
  // recovered transport after the owner has been durably acknowledged.
  createRetainReplayProbe(credentials: PrincipalCredentials): { client: RouterClient; commit(): boolean } {
    if (this.construct) return { client: this.forAgent(credentials), commit: () => true };
    const cachedClient = this.cache.get(credentials.principalId);
    const cachedTransport = this.transportCache.get(credentials.principalId);
    const transport = this.createTransport(credentials);
    const client = this.createClient(credentials, transport);
    return {
      client,
      commit: () => {
        if (
          cachedClient?.token !== credentials.token ||
          cachedTransport?.token !== credentials.token ||
          this.cache.get(credentials.principalId) !== cachedClient ||
          this.transportCache.get(credentials.principalId) !== cachedTransport
        )
          return false;
        this.cache.set(credentials.principalId, { token: credentials.token, client });
        this.transportCache.set(credentials.principalId, { token: credentials.token, transport });
        return true;
      },
    };
  }

  private createTransport(credentials: PrincipalCredentials): RouterTransport {
    if (!credentials.access) throw new AccessDeniedError();
    return new RouterTransport({
      routerUrl: this.baseUrl,
      access: credentials.access,
      principalId: credentials.principalId,
      token: () => credentials.token,
    });
  }
  private createClient(credentials: PrincipalCredentials, transport = this.transportFor(credentials)): RouterClient {
    if (!credentials.access) throw new AccessDeniedError();
    return {
      async retain(bank, content, options) {
        const response = await transport.request(transport.bankUrl(bank, "/memories"), {
          method: "POST",
          signal: options?.signal,
          body: JSON.stringify({
            items: [
              {
                content,
                document_id: options?.documentId,
                context: options?.context,
                metadata: options?.metadata,
                tags: options?.tags,
                update_mode: options?.updateMode,
              },
            ],
            async: options?.async,
            operation_id: options?.operationId,
          }),
        });
        return response.json();
      },
      async recall(bank, query, options) {
        const response = await transport.request(transport.bankUrl(bank, "/memories/recall"), {
          method: "POST",
          signal: options?.signal,
          body: JSON.stringify({
            query,
            max_tokens: options?.maxTokens,
            budget: options?.budget,
            types: options?.types,
            prefer_observations: options?.preferObservations,
          }),
        });
        return response.json() as Promise<{ results?: unknown[]; blocked?: unknown }>;
      },
    };
  }
}
