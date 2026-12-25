import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export type LogSeverity = "debug" | "info" | "warn" | "error";
export type OperationName =
  | "chat"
  | "agent"
  | "openrouter"
  | "oauth.token"
  | "google.api"
  | "gmail.search"
  | "gmail.get"
  | "gmail.send"
  | "calendar.list"
  | "calendar.get"
  | "calendar.create"
  | "docs.search"
  | "docs.get"
  | "docs.create"
  | "docs.insert"
  | "docs.export"
  | "approval";
export type OperationOutcome = "success" | "failure" | "timeout" | "cancellation";
export type ErrorCategory =
  | "authorization"
  | "account_payment_restriction"
  | "configuration"
  | "database"
  | "invalid_api_key"
  | "invalid_input"
  | "invalid_request"
  | "invalid_response"
  | "model_endpoint_not_found"
  | "network_error"
  | "no_eligible_provider"
  | "not_found"
  | "permission_privacy_restriction"
  | "rate_limited"
  | "timeout"
  | "tool_error"
  | "unknown"
  | "unsupported_operation"
  | "upstream_auth"
  | "upstream_error"
  | "upstream_permission"
  | "upstream_provider_failure";

export interface RequestLogContext {
  requestId: string;
  startedAt: number;
  signal?: AbortSignal;
}

export interface LogFields {
  requestId?: string;
  operation?: OperationName;
  durationMs?: number;
  outcome?: OperationOutcome;
  errorCategory?: ErrorCategory;
  approvalStatus?: "pending" | "approved" | "rejected" | "failed" | "uncertain" | "unavailable";
  retryAttempt?: number;
  statusCode?: number;
}

const requestContext = new AsyncLocalStorage<RequestLogContext>();
const levels: Record<LogSeverity, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const errorCategories = new Set<string>([
  "authorization",
  "account_payment_restriction",
  "configuration",
  "database",
  "invalid_api_key",
  "invalid_input",
  "invalid_request",
  "invalid_response",
  "model_endpoint_not_found",
  "network_error",
  "no_eligible_provider",
  "not_found",
  "permission_privacy_restriction",
  "rate_limited",
  "timeout",
  "tool_error",
  "unknown",
  "unsupported_operation",
  "upstream_auth",
  "upstream_error",
  "upstream_permission",
  "upstream_provider_failure",
]);
const operations = new Set<OperationName>([
  "chat",
  "agent",
  "openrouter",
  "oauth.token",
  "google.api",
  "gmail.search",
  "gmail.get",
  "gmail.send",
  "calendar.list",
  "calendar.get",
  "calendar.create",
  "docs.search",
  "docs.get",
  "docs.create",
  "docs.insert",
  "docs.export",
  "approval",
]);

const categoryAliases: Record<string, ErrorCategory> = {
  "account/payment restriction": "account_payment_restriction",
  "configuration failure": "configuration",
  confirmation: "authorization",
  database: "database",
  google_api: "upstream_error",
  google_authorization: "authorization",
  google_timeout: "timeout",
  agent_provider: "upstream_provider_failure",
  agent_timeout: "timeout",
  input_validation: "invalid_input",
  "invalid api key": "invalid_api_key",
  "invalid request": "invalid_request",
  "invalid response": "invalid_response",
  "invalid_api_key": "invalid_api_key",
  "invalid_input": "invalid_input",
  "invalid_request": "invalid_request",
  "invalid_response": "invalid_response",
  "model or endpoint not found": "model_endpoint_not_found",
  "network failure": "network_error",
  "network_error": "network_error",
  "no eligible provider": "no_eligible_provider",
  "no_eligible_provider": "no_eligible_provider",
  "openrouter_timeout": "timeout",
  "permission or privacy restriction": "permission_privacy_restriction",
  "permission_privacy_restriction": "permission_privacy_restriction",
  "provider_http_error": "upstream_provider_failure",
  "rate limit": "rate_limited",
  "rate_limited": "rate_limited",
  runner_initialization: "configuration",
  session_hydration: "database",
  unexpected: "unknown",
  "upstream provider failure": "upstream_provider_failure",
  "upstream_provider_failure": "upstream_provider_failure",
  "timeout": "timeout",
  "unsupported operation": "unsupported_operation",
  "UPSTREAM_AUTH": "upstream_auth",
  "UPSTREAM_PERMISSION": "upstream_permission",
  "NOT_FOUND": "not_found",
  "RATE_LIMITED": "rate_limited",
  "UPSTREAM_ERROR": "upstream_error",
  "TIMEOUT": "timeout",
  "NETWORK_ERROR": "network_error",
  "INVALID_RESPONSE": "invalid_response",
  "INVALID_INPUT": "invalid_input",
  "INVALID_REQUEST": "invalid_request",
  "RECONNECT_REQUIRED": "authorization",
  "SCOPE_REQUIRED": "authorization",
  "CONFIRMATION_REQUIRED": "authorization",
  "GOOGLE_API_ERROR": "upstream_error",
};

export function createRequestId(): string {
  return randomUUID();
}

export function runWithRequestContext<T>(
  context: RequestLogContext,
  callback: () => T,
): T {
  return requestContext.run(context, callback);
}

export function getRequestLogContext(): RequestLogContext | undefined {
  return requestContext.getStore();
}

export function getConfiguredLogLevel(): LogSeverity {
  const configured = process.env.LOG_LEVEL?.trim().toLowerCase();
  return configured === "debug" || configured === "info" || configured === "warn" || configured === "error"
    ? configured
    : "info";
}

export function sanitizeErrorCategory(error: unknown): ErrorCategory {
  try {
    if (typeof error === "string") {
      const category = Object.hasOwn(categoryAliases, error)
        ? categoryAliases[error]
        : errorCategories.has(error) ? error as ErrorCategory : undefined;
      return category ?? "unknown";
    }

    if (!error || typeof error !== "object") return "unknown";
    const candidate = error as { name?: unknown; category?: unknown; code?: unknown };
    if (candidate.name === "AbortError" || candidate.name === "TimeoutError") {
      return candidate.name === "TimeoutError" ? "timeout" : "unknown";
    }
    if (candidate.name === "GoogleAuthorizationError") return "authorization";
    if (candidate.name === "GoogleInputValidationError") return "invalid_input";
    if (candidate.name === "DatabaseUnavailableError") return "database";
    if (candidate.name === "OpenRouterError" && candidate.code === "CONFIGURATION") return "configuration";
    if (candidate.name === "OpenRouterError" && candidate.code === "TIMEOUT") return "timeout";

    if (typeof candidate.category === "string") {
      return sanitizeErrorCategory(candidate.category);
    }
  } catch {
    return "unknown";
  }

  return "unknown";
}

function isRequestId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function shouldLog(severity: LogSeverity): boolean {
  return levels[severity] >= levels[getConfiguredLogLevel()];
}

export function logEvent(
  severity: LogSeverity,
  event: string,
  fields: LogFields = {},
): void {
  try {
    if (!shouldLog(severity) || !/^[a-z][a-z0-9_.-]{0,80}$/.test(event)) return;

    const context = requestContext.getStore();
    const entry: Record<string, string | number> = {
      timestamp: new Date().toISOString(),
      severity,
      event,
    };
    const requestId = context?.requestId ?? fields.requestId;
    if (isRequestId(requestId)) entry.requestId = requestId;

    if (fields.operation && operations.has(fields.operation)) entry.operation = fields.operation;
    if (fields.outcome === "success" || fields.outcome === "failure" || fields.outcome === "timeout" || fields.outcome === "cancellation") {
      entry.outcome = fields.outcome;
    }
    if (
      fields.approvalStatus === "pending" ||
      fields.approvalStatus === "approved" ||
      fields.approvalStatus === "rejected" ||
      fields.approvalStatus === "failed" ||
      fields.approvalStatus === "uncertain" ||
      fields.approvalStatus === "unavailable"
    ) {
      entry.approvalStatus = fields.approvalStatus;
    }
    if (fields.errorCategory) {
      const category = sanitizeErrorCategory(fields.errorCategory);
      if (category !== "unknown" || fields.errorCategory === "unknown") {
        entry.errorCategory = category;
      }
    }
    if (typeof fields.durationMs === "number" && Number.isFinite(fields.durationMs) && fields.durationMs >= 0) {
      entry.durationMs = Math.round(fields.durationMs);
    }
    if (Number.isSafeInteger(fields.retryAttempt) && fields.retryAttempt! > 0) {
      entry.retryAttempt = fields.retryAttempt!;
    }
    if (Number.isInteger(fields.statusCode) && fields.statusCode! >= 100 && fields.statusCode! <= 599) {
      entry.statusCode = fields.statusCode!;
    }

    console[severity](JSON.stringify(entry));
  } catch {
    // Logging is best-effort and must never affect application behavior.
  }
}
