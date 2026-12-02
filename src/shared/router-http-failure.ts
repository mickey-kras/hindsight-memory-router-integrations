/** Fixed identifiers emitted by the router's native memory endpoints. */
export const UNSAFE_RESPONSE_CODE = "hindsight_unsafe_response";

const ROUTER_ERROR_CODES = [
  "agent_claim_mismatch",
  "authorization_denied",
  "auth_rate_limited",
  "auth_rate_unavailable",
  "facade_scan_unavailable",
  "hindsight_http_error",
  "hindsight_invalid_response",
  "hindsight_rate_limited",
  "hindsight_response_scan_unavailable",
  "hindsight_response_too_large",
  "hindsight_timeout",
  "hindsight_unavailable",
  UNSAFE_RESPONSE_CODE,
  "invalid_json",
  "invalid_path_encoding",
  "invalid_path_segment",
  "invalid_query",
  "invalid_reflect_body",
  "invalid_request",
  "invalid_retain_body",
  "json_too_deep",
  "not_found",
  "payload_too_large",
  "principal_concurrency_limited",
  "principal_concurrency_unavailable",
  "principal_rate_limited",
  "principal_rate_unavailable",
  "quarantine_bank_capacity_exceeded",
  "quarantine_capacity_exceeded",
  "quarantine_item_in_review",
  "quarantine_item_too_large",
  "quarantine_rate_limited",
  "quarantine_request_in_review",
  "quarantine_security_event_capacity_exceeded",
  "quarantine_write_stale",
  "quarantine_writer_capacity_exceeded",
  "recall_max_tokens_exceeded",
  "recall_query_too_large",
  "request_scan_unavailable",
  "retain_content_too_large",
  "retain_item_limit_exceeded",
  "suspicious_content",
  "unauthorized",
  "unknown_writer",
] as const;

export type RouterErrorCode = (typeof ROUTER_ERROR_CODES)[number];

export function safeRouterErrorCode(value: unknown): RouterErrorCode | undefined {
  return ROUTER_ERROR_CODES.find((known) => known === value);
}

export interface RouterHttpFailure {
  readonly status: number;
  readonly errorCode?: RouterErrorCode;
}

export function routerHttpFailure(error: unknown): RouterHttpFailure | undefined {
  if (!(error instanceof Error)) return undefined;
  return (error as Error & { routerFailure?: RouterHttpFailure }).routerFailure;
}
