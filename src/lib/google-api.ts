import "server-only";

import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { and, eq, gt, isNull } from "drizzle-orm";
import { decryptGoogleRefreshToken } from "./google-token-crypto";
import { findGoogleAccount, getGoogleConfig, markGoogleAccountRevoked } from "./auth";
import { getDatabase } from "./db";
import { googleCapabilities } from "./db/schema";
import { logEvent, sanitizeErrorCategory, type OperationName, type OperationOutcome } from "./observability";

export type GoogleAccountLabel = string;
export const GOOGLE_OPERATIONS = ["gmail.search", "gmail.get", "gmail.send", "calendar.list", "calendar.get", "calendar.create", "docs.search", "docs.get", "docs.create", "docs.insert", "docs.export"] as const;
export type GoogleOperation = typeof GOOGLE_OPERATIONS[number];
export type GoogleReadOperation = Extract<GoogleOperation, "gmail.search" | "gmail.get" | "calendar.list" | "calendar.get" | "docs.search" | "docs.get" | "docs.export">;
export class ApprovalInvalidatedError extends Error {
  constructor() {
    super("The Google connection changed. This approval is invalid. Request a new proposal.");
  }
}

export class GoogleAuthorizationError extends Error {
  constructor(public readonly code: "RECONNECT_REQUIRED" | "SCOPE_REQUIRED" | "GOOGLE_API_FAILED" | "INVALID_REQUEST" | "CONFIRMATION_REQUIRED", customMessage?: string) {
    super(customMessage ?? (code === "RECONNECT_REQUIRED" ? "Reconnect this Google account to continue." : code === "SCOPE_REQUIRED" ? "Reconnect this Google account and grant the required permission." : code === "CONFIRMATION_REQUIRED" ? "Confirm this exact action in a separate user turn before it can run." : code === "INVALID_REQUEST" ? "The Google API request is invalid." : "The Google service could not complete the request."));
    this.name = "GoogleAuthorizationError";
  }
}

/**
 * Structured error categories for upstream Google API and OAuth token endpoint failures.
 * Distinct from GoogleAuthorizationError (account/scope/capability issues) and
 * GoogleInputValidationError (caller input validation).
 */
export type GoogleApiErrorCategory =
  | "UPSTREAM_AUTH"
  | "UPSTREAM_PERMISSION"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "UPSTREAM_ERROR"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "INVALID_RESPONSE";

export interface GoogleApiErrorOptions {
  category: GoogleApiErrorCategory;
  status?: number;
  retryable: boolean;
  retryAfterMs?: number;
  mayHaveExecuted: boolean;
  operation?: GoogleOperation | "oauth.token";
  message?: string;
}

function defaultGoogleApiErrorMessage(category: GoogleApiErrorCategory, status?: number): string {
  switch (category) {
    case "UPSTREAM_AUTH":
      return "Google rejected the access credential (HTTP 401).";
    case "UPSTREAM_PERMISSION":
      return "Google denied permission for this operation (HTTP 403).";
    case "NOT_FOUND":
      return "The requested Google resource was not found (HTTP 404).";
    case "RATE_LIMITED":
      return "Google API rate limit exceeded (HTTP 429).";
    case "TIMEOUT":
      return "The Google API request timed out.";
    case "NETWORK_ERROR":
      return "A network error occurred while contacting Google.";
    case "INVALID_RESPONSE":
      return "Google returned an invalid response.";
    case "UPSTREAM_ERROR":
      return status ? `Google service returned an error (HTTP ${status}).` : "Google service returned an error.";
  }
}

export class GoogleApiError extends Error {
  public readonly code = "GOOGLE_API_ERROR" as const;
  public readonly category: GoogleApiErrorCategory;
  public readonly status?: number;
  public readonly retryable: boolean;
  public readonly retryAfterMs?: number;
  public readonly mayHaveExecuted: boolean;
  public readonly operation?: GoogleOperation | "oauth.token";

  constructor(options: GoogleApiErrorOptions) {
    super(options.message ?? defaultGoogleApiErrorMessage(options.category, options.status));
    this.name = "GoogleApiError";
    this.category = options.category;
    this.status = options.status;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
    this.mayHaveExecuted = options.mayHaveExecuted;
    this.operation = options.operation;
  }
}

export const GOOGLE_API_TIMEOUTS = {
  tokenMs: 10_000,
  readMs: 15_000,
  writeMs: 25_000,
} as const;

interface TimeoutSignalHandle {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
}

function createTimeoutSignal(timeoutMs: number, callerSignal?: AbortSignal): TimeoutSignalHandle {
  const controller = new AbortController();
  let timedOut = false;

  const onTimeout = () => {
    timedOut = true;
    controller.abort(new DOMException("The request timed out.", "TimeoutError"));
  };

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  };

  if (callerSignal?.aborted) {
    onCallerAbort();
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = setTimeout(onTimeout, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

function parseRetryAfterMs(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 3_600_000);
    }
    return undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.min(Math.max(0, timestamp - Date.now()), 3_600_000);
  }
  return undefined;
}

function classifyGoogleHttpError(
  status: number,
  retryAfterHeader: string | null | undefined,
  isWrite: boolean,
  operation: GoogleOperation | "oauth.token",
): GoogleApiError {
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  if (status === 401) {
    return new GoogleApiError({ category: "UPSTREAM_AUTH", status, retryable: false, mayHaveExecuted: false, operation });
  }
  if (status === 403) {
    return new GoogleApiError({ category: "UPSTREAM_PERMISSION", status, retryable: false, mayHaveExecuted: false, operation });
  }
  if (status === 404) {
    return new GoogleApiError({ category: "NOT_FOUND", status, retryable: false, mayHaveExecuted: false, operation });
  }
  if (status === 429) {
    return new GoogleApiError({ category: "RATE_LIMITED", status, retryable: !isWrite, retryAfterMs, mayHaveExecuted: false, operation });
  }
  if (status >= 500) {
    return new GoogleApiError({ category: "UPSTREAM_ERROR", status, retryable: !isWrite, retryAfterMs, mayHaveExecuted: isWrite, operation });
  }
  // Other 4xx responses (e.g. 400, 409, 412) are definitive upstream rejections.
  return new GoogleApiError({ category: "UPSTREAM_ERROR", status, retryable: false, mayHaveExecuted: false, operation });
}

function toAbortError(callerSignal: AbortSignal | undefined, fallback: unknown): unknown {
  if (callerSignal?.reason !== undefined) return callerSignal.reason;
  if (fallback instanceof Error) return fallback;
  return new DOMException("The operation was aborted.", "AbortError");
}

/**
 * Waits for `delayMs` milliseconds, but rejects immediately (cleaning up the timer)
 * if `callerSignal` fires before the delay completes.  This lets retry backoff honour
 * caller cancellation without leaving dangling timers.
 */
function sleepWithAbort(delayMs: number, callerSignal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (callerSignal?.aborted) {
      reject(toAbortError(callerSignal, undefined));
      return;
    }
    const timer = setTimeout(() => {
      callerSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    function onAbort() {
      clearTimeout(timer);
      reject(toAbortError(callerSignal, undefined));
    }
    callerSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Thrown when user-supplied input fields (recipient addresses, header values) are
 * syntactically invalid. This is distinct from GoogleAuthorizationError and must
 * never trigger reconnect flows. Maps to HTTP 400 at API boundaries.
 */
export class GoogleInputValidationError extends Error {
  public readonly code = "INVALID_INPUT" as const;
  constructor(message: string) {
    super(message);
    this.name = "GoogleInputValidationError";
  }
}

/**
 * Returns true if the string contains any ASCII control character:
 * NUL (0x00), TAB (0x09), LF (0x0A), CR (0x0D), other C0 controls (0x01-0x1F), or DEL (0x7F).
 * Tabs are explicitly rejected: this application has no use for them in header values.
 */
export function hasAsciiControlChars(value: string): boolean {
  return /[\x00-\x1F\x7F]/.test(value);
}

const tokenCache = new Map<string, { token: string; expiresAt: number; accountVersion: number; connectionId: string; identityId: string }>();

/**
 * Map for coalescing in‑flight OAuth refreshes. The key combines the Google account ID
 * and the account version (derived from updatedAt). Only one refresh request is issued
 * per unique key; concurrent callers share the same Promise.
 */
const refreshInFlight = new Map<string, Promise<string>>();

/**
 * Returns a shared refresh Promise for the given key, creating it via `createFn`
 * if none exists. The Promise is removed from the map once settled.
 */
function getRefreshPromise(key: string, createFn: () => Promise<string>): Promise<string> {
  const existing = refreshInFlight.get(key);
  if (existing) return existing;
  const p = createFn().finally(() => {
    // Cleanup – only delete if the stored promise is this one to avoid race where a new one was set.
    if (refreshInFlight.get(key) === p) {
      refreshInFlight.delete(key);
    }
  });
  refreshInFlight.set(key, p);
  return p;
}

const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const scopes: Record<GoogleOperation, string> = {
  "gmail.search": "https://www.googleapis.com/auth/gmail.modify", "gmail.get": "https://www.googleapis.com/auth/gmail.modify", "gmail.send": "https://www.googleapis.com/auth/gmail.send",
  "calendar.list": "https://www.googleapis.com/auth/calendar.events", "calendar.get": "https://www.googleapis.com/auth/calendar.events", "calendar.create": "https://www.googleapis.com/auth/calendar.events",
  "docs.search": "https://www.googleapis.com/auth/drive.readonly", "docs.get": "https://www.googleapis.com/auth/documents", "docs.create": "https://www.googleapis.com/auth/documents", "docs.insert": "https://www.googleapis.com/auth/documents", "docs.export": "https://www.googleapis.com/auth/drive.readonly",
};
const writes = new Set<GoogleOperation>(["gmail.send", "calendar.create", "docs.create", "docs.insert"]);
function googleAccountVersion(account: { updatedAt?: Date }): number {
  return account.updatedAt instanceof Date ? account.updatedAt.getTime() : 0;
}

/**
 * Awaits `promise` while honouring `callerSignal`. If `callerSignal` aborts before
 * `promise` settles, the returned Promise rejects immediately with the abort error
 * without cancelling `promise` itself (so other callers sharing `promise` are unaffected).
 */
function awaitWithAbort<T>(promise: Promise<T>, callerSignal?: AbortSignal): Promise<T> {
  if (!callerSignal) return promise;
  if (callerSignal.aborted) {
    return Promise.reject(toAbortError(callerSignal, undefined));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(toAbortError(callerSignal, undefined));
    };
    callerSignal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        callerSignal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        callerSignal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export type GoogleAccountBinding = Readonly<{ id: string; identityId: string; connectionId: string }>;

function matchesAccount(account: GoogleAccountBinding, expected: GoogleAccountBinding) {
  return Boolean(expected?.id && expected.identityId && expected.connectionId) &&
    account.id === expected.id && account.identityId === expected.identityId &&
    account.connectionId === expected.connectionId;
}

async function accessToken(userId: string, label: GoogleAccountLabel, expectedBinding: GoogleAccountBinding, callerSignal?: AbortSignal): Promise<string> {
  if (callerSignal?.aborted) {
    throw toAbortError(callerSignal, undefined);
  }
  const account = await findGoogleAccount(userId, label);
  if (!account || account.status !== "active" || !matchesAccount(account, expectedBinding))
    throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
  if (callerSignal?.aborted) {
    throw toAbortError(callerSignal, undefined);
  }
  const accountVersion = googleAccountVersion(account);
  const cached = tokenCache.get(account.id);
  if (cached && cached.connectionId === account.connectionId && cached.identityId === account.identityId && cached.accountVersion === accountVersion && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const refreshKey = `${account.id}:${account.identityId}:${account.connectionId}:${accountVersion}`;
  // Coalesce concurrent refreshes using the shared map, while letting individual callers abort their wait.
  const refreshPromise = getRefreshPromise(refreshKey, async () => {
    const refreshToken = decryptGoogleRefreshToken(account.refreshTokenCiphertext);
    const { clientId, clientSecret } = getGoogleConfig();
    // Do NOT pass callerSignal here: the promise is shared across concurrent callers
    // with potentially different (or no) cancellation signals. A single caller's abort
    // must not propagate to all others. The internal timeout is sufficient.
    const timeoutHandle = createTimeoutSignal(GOOGLE_API_TIMEOUTS.tokenMs);
    try {
      let response: Response;
      try {
        response = await fetch(GOOGLE_TOKEN_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }),
          signal: timeoutHandle.signal,
        });
      } catch {
        if (timeoutHandle.didTimeout()) {
          throw new GoogleApiError({ category: "TIMEOUT", retryable: true, mayHaveExecuted: false, operation: "oauth.token" });
        }
        // callerSignal is not wired into this fetch (shared promise); network errors propagate as-is.
        throw new GoogleApiError({ category: "NETWORK_ERROR", retryable: true, mayHaveExecuted: false, operation: "oauth.token" });
      }
      let payload: unknown = null;
      let jsonParseFailed = false;
      try {
        payload = await response.json();
      } catch {
        if (timeoutHandle.didTimeout()) {
          throw new GoogleApiError({ category: "TIMEOUT", retryable: true, mayHaveExecuted: false, operation: "oauth.token" });
        }
        jsonParseFailed = true;
      }
      const record = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
      if (!response.ok) {
        if (record.error === "invalid_grant") {
          const entry = tokenCache.get(account.id);
          if (entry?.connectionId === account.connectionId && entry.identityId === account.identityId &&
              entry.accountVersion === accountVersion) tokenCache.delete(account.id);
          await markGoogleAccountRevoked(userId, label, account.id, account.connectionId);
          throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
        }
        throw classifyGoogleHttpError(response.status, response.headers?.get?.("retry-after"), false, "oauth.token");
      }
      if (jsonParseFailed || typeof record.access_token !== "string") {
        throw new GoogleApiError({ category: "INVALID_RESPONSE", status: response.status, retryable: false, mayHaveExecuted: false, operation: "oauth.token" });
      }
      const tokenStr = record.access_token as string;
      // A reconnect can reuse both the row ID and updatedAt. Revalidate after the
      // network await, then replace only the entry observed by this refresh.
      const current = await findGoogleAccount(userId, label);
      if (!current || current.status !== "active" || !matchesAccount(current, expectedBinding)) {
        throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
      }
      if (googleAccountVersion(current) === accountVersion && tokenCache.get(account.id) === cached) {
        tokenCache.set(account.id, {
          token: tokenStr,
          connectionId: account.connectionId,
          identityId: account.identityId,
          expiresAt: Date.now() + (typeof record.expires_in === "number" ? record.expires_in : 3600) * 1000,
          accountVersion,
        });
      }
      return tokenStr;
    } finally {
      timeoutHandle.cleanup();
    }
  });
  return awaitWithAbort(refreshPromise, callerSignal);
}

async function apiRequest<T>(userId: string, label: GoogleAccountLabel, operation: GoogleOperation, url: string, method: string, body: unknown, expectedBinding: GoogleAccountBinding, callerSignal?: AbortSignal): Promise<T> {
  const startedAt = Date.now();
  logEvent("info", "google.api.started", { operation });
  try {
    const result = await apiRequestWithRetries<T>(userId, label, operation, url, method, body, expectedBinding, callerSignal);
    logEvent("info", "google.api.completed", {
      operation,
      durationMs: Math.max(0, Date.now() - startedAt),
      outcome: "success",
    });
    return result;
  } catch (error) {
    const googleError = error instanceof GoogleApiError ? error : undefined;
    const outcome: OperationOutcome = callerSignal?.aborted
      ? "cancellation"
      : googleError?.category === "TIMEOUT" ? "timeout" : "failure";
    const loggedOperation: OperationName = googleError?.operation === "oauth.token" ? "oauth.token" : operation;
    logEvent(outcome === "failure" ? "error" : "warn", "google.api.completed", {
      operation: loggedOperation,
      durationMs: Math.max(0, Date.now() - startedAt),
      outcome,
      ...(outcome === "cancellation" ? {} : { errorCategory: sanitizeErrorCategory(error) }),
      ...(googleError?.status ? { statusCode: googleError.status } : {}),
    });
    throw error;
  }
}

// Only raise this before fetch starts. An abort during a write may have executed.
export class UndispatchedWriteAbort extends DOMException {
  constructor() {
    super("Write cancelled before dispatch.", "AbortError");
  }
}

async function apiRequestWithRetries<T>(userId: string, label: GoogleAccountLabel, operation: GoogleOperation, url: string, method: string, body: unknown, expectedBinding: GoogleAccountBinding, callerSignal?: AbortSignal): Promise<T> {
  if (callerSignal?.aborted) {
    if (writes.has(operation)) throw new UndispatchedWriteAbort();
    throw toAbortError(callerSignal, undefined);
  }
  if (!expectedBinding?.id || !expectedBinding.identityId || !expectedBinding.connectionId) {
    throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
  }
  const account = await findGoogleAccount(userId, label);
  if (!account || account.status !== "active" || !matchesAccount(account, expectedBinding))
    throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
  if (!account.grantedScopes.includes(scopes[operation]))
    throw new GoogleAuthorizationError("SCOPE_REQUIRED");
  const binding = { id: account.id, identityId: account.identityId, connectionId: account.connectionId };
  const isWrite = writes.has(operation);
  let token = await accessToken(userId, label, binding, callerSignal).catch(error => {
    if (isWrite && callerSignal?.aborted) throw new UndispatchedWriteAbort();
    throw error;
  });

  const isIdempotentRead = !isWrite && (
    operation === "gmail.search" || operation === "gmail.get" ||
    operation === "calendar.list" || operation === "calendar.get" ||
    operation === "docs.search" || operation === "docs.get" ||
    operation === "docs.export"
  );
  const timeoutMs = isWrite ? GOOGLE_API_TIMEOUTS.writeMs : GOOGLE_API_TIMEOUTS.readMs;

  const maxAttempts = isIdempotentRead ? 3 : 1;
  let attempt = 0;
  const startTime = Date.now();
  let backoff = 500; // initial ms
  // Track whether we have already attempted a 401 token refresh, so we retry at most once.
  let hasRetried401 = false;

  while (true) {
    if (callerSignal?.aborted) {
      if (isWrite) throw new UndispatchedWriteAbort();
      throw toAbortError(callerSignal, undefined);
    }
    // Revalidate immediately before dispatch, including after a refresh or retry delay.
    const current = await findGoogleAccount(userId, label);
    if (!current || current.status !== "active" || !matchesAccount(current, binding)) {
      throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
    }
    if (!current.grantedScopes.includes(scopes[operation])) throw new GoogleAuthorizationError("SCOPE_REQUIRED");
    if (isWrite && callerSignal?.aborted) throw new UndispatchedWriteAbort();
    attempt++;
    const timeoutHandle = createTimeoutSignal(timeoutMs, callerSignal);
    try {
      let response: Response;
      try {
        response = await fetch(url, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: timeoutHandle.signal,
        });
      } catch (error) {
        if (timeoutHandle.didTimeout()) {
          const timeoutErr = new GoogleApiError({ category: "TIMEOUT", retryable: !isWrite, mayHaveExecuted: isWrite, operation });
          // Reads: retry on timeout if budget and attempts remain.
          if (isIdempotentRead && attempt < maxAttempts) {
            const delay = Math.random() * backoff;
            if (Date.now() - startTime + delay <= 25_000) {
              logEvent("warn", "google.api.retry", {
                operation,
                retryAttempt: attempt + 1,
                errorCategory: "timeout",
              });
              await sleepWithAbort(delay, callerSignal);
              backoff *= 2;
              continue;
            }
          }
          throw timeoutErr;
        }
        if (callerSignal?.aborted) {
          throw toAbortError(callerSignal, error);
        }
        const networkErr = new GoogleApiError({ category: "NETWORK_ERROR", retryable: !isWrite, mayHaveExecuted: isWrite, operation });
        // Reads: retry on network error if budget and attempts remain.
        if (isIdempotentRead && attempt < maxAttempts) {
          const delay = Math.random() * backoff;
          if (Date.now() - startTime + delay <= 25_000) {
            logEvent("warn", "google.api.retry", {
              operation,
              retryAttempt: attempt + 1,
              errorCategory: "network_error",
            });
            await sleepWithAbort(delay, callerSignal);
            backoff *= 2;
            continue;
          }
        }
        throw networkErr;
      }

      if (!response.ok) {
        const err = classifyGoogleHttpError(response.status, response.headers?.get?.("retry-after"), isWrite, operation);
        if (response.status === 401) {
          // Only evict if the cached token is the exact rejected one (avoid evicting a newer refresh).
          const rejected = tokenCache.get(account.id);
          if (rejected?.token === token && rejected.connectionId === binding.connectionId &&
              rejected.identityId === binding.identityId) {
            tokenCache.delete(account.id);
          }
          // 401 handling for reads: fetch a fresh token and retry exactly once.
          if (isIdempotentRead && !hasRetried401) {
            hasRetried401 = true;
            logEvent("warn", "google.api.retry", {
              operation,
              retryAttempt: attempt + 1,
              errorCategory: "upstream_auth",
            });
            token = await accessToken(userId, label, binding, callerSignal);
            continue;
          }
        }
        // Determine if we should schedule a retry based on err.retryable and attempts left.
        if (isIdempotentRead && err.retryable && attempt < maxAttempts) {
          const retryAfterFloor = err.retryAfterMs ?? 0;
          const jitteredBackoff = Math.random() * backoff;
          const delay = Math.max(retryAfterFloor, jitteredBackoff);
          // Respect total 25s retry budget; on exhaustion throw the original classified error.
          if (Date.now() - startTime + delay > 25_000) {
            throw err;
          }
          logEvent("warn", "google.api.retry", {
            operation,
            retryAttempt: attempt + 1,
            errorCategory: sanitizeErrorCategory(err.category),
          });
          await sleepWithAbort(delay, callerSignal);
          backoff *= 2;
          continue; // retry loop
        }
        // Non‑retryable or attempts exhausted.
        throw err;
      }

      // Successful response
      try {
        if (operation === "docs.export") return await response.text() as T;
        return await response.json() as T;
      } catch (error) {
        if (timeoutHandle.didTimeout()) {
          throw new GoogleApiError({ category: "TIMEOUT", retryable: !isWrite, mayHaveExecuted: isWrite, operation });
        }
        if (callerSignal?.aborted) {
          throw toAbortError(callerSignal, error);
        }
        throw new GoogleApiError({ category: "INVALID_RESPONSE", status: response.status, retryable: false, mayHaveExecuted: isWrite, operation });
      }
    } finally {
      // Cleanup timeout
      timeoutHandle.cleanup();
    }
    // break after return inside try
  }
}
function googleUrl(path: string, params?: Record<string, string>): string { const url = new URL(`https://www.googleapis.com/${path}`); for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, value); return url.toString(); }
function docsUrl(path: string, params?: Record<string, string>): string { const url = new URL(`https://docs.googleapis.com/${path}`); for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, value); return url.toString(); }

const EMAIL_ADDR_REGEX = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

function validateSingleRecipient(recipient: string): boolean {
  const trimmed = recipient.trim();
  if (!trimmed) return false;
  // Reject any ASCII control characters in the entire recipient token (after trimming).
  if (hasAsciiControlChars(trimmed)) return false;
  const angleMatch = /^(.*)<([^<>]+)>$/.exec(trimmed);
  if (angleMatch) {
    const displayNameRaw = angleMatch[1].trimEnd();
    const addr = angleMatch[2].trim();
    if (displayNameRaw) {
      const isQuoted = displayNameRaw.startsWith('"');
      if (isQuoted) {
        // Must be fully and properly quoted: starts and ends with an unescaped '"'.
        if (!displayNameRaw.endsWith('"') || displayNameRaw.length < 2) return false;
        // Walk interior to verify no unescaped interior '"' and no dangling '\'.
        const interior = displayNameRaw.slice(1, -1);
        let esc = false;
        for (let i = 0; i < interior.length; i++) {
          const c = interior[i];
          if (esc) { esc = false; continue; }
          if (c === "\\") {
            if (i + 1 >= interior.length) return false; // dangling backslash
            esc = true;
            continue;
          }
          if (c === '"') return false; // unescaped interior quote
        }
        if (esc) return false; // dangling backslash at end of interior
      }
      // Reject ASCII control characters in display name (whether quoted or unquoted).
      if (hasAsciiControlChars(displayNameRaw)) return false;
    }
    return EMAIL_ADDR_REGEX.test(addr);
  }
  return EMAIL_ADDR_REGEX.test(trimmed);
}

function splitEmailRecipients(raw: string): string[] | null {
  const recipients: string[] = [];
  let current = "";
  let inQuotes = false;
  let inAngle = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (escaped) {
      // Inside a quoted string a backslash-escaped character is literal.
      // Only '\' and '"' are valid escapes per RFC 5321/2822; we accept any
      // escaped byte here to avoid false negatives on well-formed input.
      escaped = false;
      current += char;
      continue;
    }
    if (char === "\\" && inQuotes) {
      // Peek ahead: a trailing backslash with nothing following is malformed.
      if (i + 1 >= raw.length) return null;
      escaped = true;
      current += char;
      continue;
    }
    if (char === '"' && !inAngle) {
      inQuotes = !inQuotes;
      current += char;
    } else if (char === "<" && !inQuotes) {
      inAngle = true;
      current += char;
    } else if (char === ">" && !inQuotes) {
      inAngle = false;
      current += char;
    } else if (char === "," && !inQuotes && !inAngle) {
      if (!current.trim()) return null;
      recipients.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (inQuotes || inAngle || escaped) return null;
  if (!current.trim()) return null;
  recipients.push(current.trim());
  return recipients;
}

export function isValidRecipientAddress(raw: string): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  // Reject all ASCII control characters (NUL, CR, LF, TAB, DEL, other C0 controls).
  if (hasAsciiControlChars(raw)) return false;
  const list = splitEmailRecipients(raw.trim());
  if (!list || list.length === 0) return false;
  return list.every(validateSingleRecipient);
}

/**
 * RFC 2047 §2: encode a text string as one or more B-encoded encoded-words.
 *
 * Rules enforced:
 * - Pure ASCII strings are returned as-is (no unnecessary encoding).
 * - Each encoded-word is at most 75 characters: "=?UTF-8?B?" (10) + base64 + "?=" (2).
 *   The base64 of N source bytes is ceil(N/3)*4 characters; with 10+2=12 overhead the
 *   base64 budget is 63 characters → at most 47 source bytes per word (ceil(47/3)*4=64).
 *   We use a conservative maximum of 45 source bytes → 60 base64 chars → 72 total (< 75).
 * - Splits happen only at valid Unicode code-point boundaries (never mid-surrogate-pair
 *   or mid-multi-byte-sequence). We iterate by code point and accumulate UTF-8 bytes.
 * - Multiple encoded-words are joined by "\r\n " (valid MIME header folding whitespace).
 */
export function encodeMimeHeaderWords(text: string): string {
  // If purely ASCII, return as-is.
  if (!/[^\x00-\x7F]/.test(text)) return text;

  const MAX_SOURCE_BYTES = 45;
  const words: string[] = [];
  let chunkBytes: number[] = [];

  // Iterate by Unicode code point to avoid splitting surrogate pairs.
  for (const cp of text) {
    const cpBytes = Array.from(Buffer.from(cp, "utf-8"));
    if (chunkBytes.length + cpBytes.length > MAX_SOURCE_BYTES) {
      // Flush current chunk.
      words.push(`=?UTF-8?B?${Buffer.from(chunkBytes).toString("base64")}?=`);
      chunkBytes = [];
    }
    chunkBytes.push(...cpBytes);
  }
  if (chunkBytes.length > 0) {
    words.push(`=?UTF-8?B?${Buffer.from(chunkBytes).toString("base64")}?=`);
  }
  return words.join("\r\n ");
}

/**
 * Encode an email subject line for use in a MIME header.
 * Pure ASCII subjects are returned unchanged. Non-ASCII subjects are encoded
 * per RFC 2047 with chunking and folding (see encodeMimeHeaderWords).
 */
export function encodeMimeSubject(subject: string): string {
  return encodeMimeHeaderWords(subject);
}

/**
 * Unquote a quoted display name string (must start and end with '"') and
 * unescape backslash-escaped characters. Returns the unescaped plain text.
 */
function unquoteDisplayName(quoted: string): string {
  if (!quoted.startsWith('"') || !quoted.endsWith('"') || quoted.length < 2) return quoted;
  const interior = quoted.slice(1, -1);
  let result = "";
  let esc = false;
  for (const c of interior) {
    if (esc) { result += c; esc = false; continue; }
    if (c === "\\") { esc = true; continue; }
    result += c;
  }
  return result;
}

/**
 * Format a validated recipient address string for use in a MIME "To:" header value.
 *
 * For recipients with non-ASCII display names the display name is RFC 2047 B-encoded.
 * Display names that are purely ASCII are preserved verbatim (no encoding needed).
 * Non-ASCII display names are unquoted first if quoted, then encoded as an encoded-word
 * sequence placed before the angle-addr (never inside quotes alongside an encoded-word).
 *
 * This function expects input that has already passed isValidRecipientAddress().
 */
function formatMimeToHeader(to: string): string {
  const list = splitEmailRecipients(to.trim());
  if (!list) return to.trim();
  const parts = list.map((recipient) => {
    const trimmed = recipient.trim();
    const angleMatch = /^(.*)<([^<>]+)>$/.exec(trimmed);
    if (angleMatch) {
      const displayNameRaw = angleMatch[1].trimEnd();
      const addr = angleMatch[2].trim();
      if (displayNameRaw && /[^\x00-\x7F]/.test(displayNameRaw)) {
        // Unquote if quoted, then RFC 2047 encode the plain text display name.
        const plain = displayNameRaw.startsWith('"') ? unquoteDisplayName(displayNameRaw) : displayNameRaw;
        const encoded = encodeMimeHeaderWords(plain);
        return `${encoded} <${addr}>`;
      }
      return trimmed;
    }
    return trimmed;
  });
  return parts.join(", ");
}

/**
 * Validate Gmail send input fields, throwing GoogleInputValidationError for
 * any syntactically invalid or potentially header-injecting values.
 * This must be called before any MIME serialization or API call.
 */
function validateGmailSendInput(input: { to: unknown; subject: unknown; body: unknown }): asserts input is { to: string; subject: string; body: string } {
  if (typeof input.to !== "string") throw new GoogleInputValidationError("Recipient address must be a string.");
  if (typeof input.subject !== "string") throw new GoogleInputValidationError("Subject must be a string.");
  if (typeof input.body !== "string") throw new GoogleInputValidationError("Body must be a string.");
  if (hasAsciiControlChars(input.to)) throw new GoogleInputValidationError("Recipient address contains illegal control characters.");
  if (hasAsciiControlChars(input.subject)) throw new GoogleInputValidationError("Subject contains illegal control characters.");
  if (!isValidRecipientAddress(input.to)) throw new GoogleInputValidationError("Invalid recipient email address format.");
}

export const googleBroker = {
  searchDocuments(userId: string, label: GoogleAccountLabel, name: string, matchMode: "exact" | "partial" = "exact", pageToken: string | undefined, expectedBinding: GoogleAccountBinding, signal?: AbortSignal) {
    const escaped = name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const nameQuery = matchMode === "exact" ? `name = '${escaped}'` : `name contains '${escaped}'`;
    return apiRequest<{ files?: unknown[]; nextPageToken?: unknown }>(userId, label, "docs.search", googleUrl("drive/v3/files", {
      q: `mimeType = 'application/vnd.google-apps.document' and trashed = false and ${nameQuery}`,
      pageSize: "10", fields: "nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink)", ...(pageToken ? { pageToken } : {}),
    }), "GET", undefined, expectedBinding, signal);
  },
  searchGmail(userId: string, label: GoogleAccountLabel, query: string, maxResults = 20, expectedBinding: GoogleAccountBinding, signal?: AbortSignal) { return apiRequest(userId, label, "gmail.search", googleUrl("gmail/v1/users/me/messages", { q: query, maxResults: String(Math.min(Math.max(maxResults, 1), 100)) }), "GET", undefined, expectedBinding, signal); },
  getGmailMessage(userId: string, label: GoogleAccountLabel, messageId: string, expectedBinding: GoogleAccountBinding, signal?: AbortSignal) { return apiRequest(userId, label, "gmail.get", googleUrl(`gmail/v1/users/me/messages/${encodeURIComponent(messageId)}`, { format: "full" }), "GET", undefined, expectedBinding, signal); },
  getGmailMessageMetadata(userId: string, label: GoogleAccountLabel, messageId: string, expectedBinding: GoogleAccountBinding, signal?: AbortSignal) {
    const url = new URL(`https://www.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}`);
    url.searchParams.set("format", "metadata");
    for (const header of ["Subject", "From", "To", "Date"]) {
      url.searchParams.append("metadataHeaders", header);
    }
    return apiRequest(userId, label, "gmail.search", url.toString(), "GET", undefined, expectedBinding, signal);
  },
  async sendGmail(userId: string, label: GoogleAccountLabel, input: { to: string; subject: string; body: string }, expectedBinding: GoogleAccountBinding, signal?: AbortSignal) {
    validateGmailSendInput(input);
    const toHeader = formatMimeToHeader(input.to.trim());
    const encodedSubject = encodeMimeSubject(input.subject);
    const raw = Buffer.from(`To: ${toHeader}\r\nSubject: ${encodedSubject}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${input.body}`).toString("base64url");
    return apiRequest(userId, label, "gmail.send", googleUrl("gmail/v1/users/me/messages/send"), "POST", { raw }, expectedBinding, signal);
  },
  listCalendarEvents(userId: string, label: GoogleAccountLabel, calendarId = "primary", timeMin: string | undefined, timeMax: string | undefined, expectedBinding: GoogleAccountBinding, signal?: AbortSignal) { return apiRequest(userId, label, "calendar.list", googleUrl(`calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, { ...(timeMin ? { timeMin } : {}), ...(timeMax ? { timeMax } : {}), singleEvents: "true", orderBy: "startTime" }), "GET", undefined, expectedBinding, signal); },
  getCalendarEvent(userId: string, label: GoogleAccountLabel, eventId: string, calendarId = "primary", expectedBinding: GoogleAccountBinding, signal?: AbortSignal) { return apiRequest(userId, label, "calendar.get", googleUrl(`calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`), "GET", undefined, expectedBinding, signal); },
  createCalendarEvent(userId: string, label: GoogleAccountLabel, event: Record<string, unknown>, calendarId = "primary", expectedBinding: GoogleAccountBinding, signal?: AbortSignal) { return apiRequest(userId, label, "calendar.create", googleUrl(`calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`), "POST", event, expectedBinding, signal); },
  getDocument(userId: string, label: GoogleAccountLabel, documentId: string, expectedBinding: GoogleAccountBinding, signal?: AbortSignal) { return apiRequest(userId, label, "docs.get", docsUrl(`v1/documents/${encodeURIComponent(documentId)}`), "GET", undefined, expectedBinding, signal); },
  createDocument(userId: string, label: GoogleAccountLabel, title: string, expectedBinding: GoogleAccountBinding, signal?: AbortSignal) { return apiRequest(userId, label, "docs.create", docsUrl("v1/documents"), "POST", { title }, expectedBinding, signal); },
  insertDocumentText(userId: string, label: GoogleAccountLabel, documentId: string, text: string, expectedBinding: GoogleAccountBinding, signal?: AbortSignal) { return apiRequest(userId, label, "docs.insert", docsUrl(`v1/documents/${encodeURIComponent(documentId)}:batchUpdate`), "POST", { requests: [{ insertText: { location: { index: 1 }, text } }] }, expectedBinding, signal); },
  exportDocument(userId: string, label: GoogleAccountLabel, documentId: string, mimeType = "text/plain", expectedBinding: GoogleAccountBinding, signal?: AbortSignal) { return apiRequest(userId, label, "docs.export", googleUrl(`drive/v3/files/${encodeURIComponent(documentId)}/export`, { mimeType }), "GET", undefined, expectedBinding, signal); },
};
export const googleReadBroker = googleBroker;

const CAPABILITY_ISSUER = "ai-personal-assistant";
function capabilityKey(): Uint8Array { const secret = process.env.GOOGLE_CAPABILITY_SECRET; if (!secret || secret.length < 32) throw new Error("GOOGLE_CAPABILITY_SECRET must be configured with at least 32 characters."); return new TextEncoder().encode(secret); }
// Capabilities are operation and account scoped, short lived, and bound to the exact write payload.
// The chat route supplies write grants only after matching a separately confirmed pending action.
export async function issueGoogleCapability(userId: string, label: GoogleAccountLabel, operations: readonly GoogleOperation[], ttlSeconds = 300, approvedPayloads: Record<string, string> = {}, expectedBinding?: GoogleAccountBinding): Promise<string> {
  if (!operations.length || operations.some((operation) => !GOOGLE_OPERATIONS.includes(operation))) throw new GoogleAuthorizationError("INVALID_REQUEST");
  const account = await findGoogleAccount(userId, label);
  if (!account || account.status !== "active") throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
  if (expectedBinding !== undefined && !matchesAccount(account, expectedBinding)) throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
  if (operations.some((operation) => !account.grantedScopes.includes(scopes[operation]))) throw new GoogleAuthorizationError("SCOPE_REQUIRED");
  const permitted = operations.filter((operation) => !writes.has(operation) || Boolean(approvedPayloads[operation]));
  if (!permitted.length) throw new GoogleAuthorizationError("CONFIRMATION_REQUIRED");
  if (permitted.some((operation) => writes.has(operation)) && !expectedBinding) {
    throw new GoogleAuthorizationError("CONFIRMATION_REQUIRED");
  }
  const nonce = randomUUID();
  const expiresAt = new Date(Date.now() + Math.min(Math.max(ttlSeconds, 1), 600) * 1000);
  await getDatabase().insert(googleCapabilities).values({ nonce, expiresAt });
  return new SignJWT({ label, operations: permitted, approvedPayloads, accountId: account.id, accountIdentityId: account.identityId, connectionId: account.connectionId, accountVersion: googleAccountVersion(account), nonce }).setProtectedHeader({ alg: "HS256" }).setIssuer(CAPABILITY_ISSUER).setSubject(userId).setIssuedAt().setExpirationTime(expiresAt).sign(capabilityKey());
}
export async function issueGoogleProposalCapability(userId: string, label: GoogleAccountLabel, operation: GoogleOperation, conversationId: string, ttlSeconds = 300): Promise<string> {
  if (!writes.has(operation)) throw new GoogleAuthorizationError("INVALID_REQUEST");
  const account = await findGoogleAccount(userId, label);
  if (!account || account.status !== "active") throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
  if (!account.grantedScopes.includes(scopes[operation])) throw new GoogleAuthorizationError("SCOPE_REQUIRED");
  const nonce = randomUUID();
  const expiresAt = new Date(Date.now() + Math.min(Math.max(ttlSeconds, 1), 600) * 1000);
  await getDatabase().insert(googleCapabilities).values({ nonce, expiresAt });
  return new SignJWT({ label, operation, conversationId, accountId: account.id, accountIdentityId: account.identityId, connectionId: account.connectionId, accountVersion: googleAccountVersion(account), purpose: "propose", nonce }).setProtectedHeader({ alg: "HS256" }).setIssuer(CAPABILITY_ISSUER).setSubject(userId).setIssuedAt().setExpirationTime(expiresAt).sign(capabilityKey());
}
async function consumeCapabilityNonce(nonce: string) {
  const consumedAt = new Date();
  const consumed = await getDatabase().update(googleCapabilities).set({ consumedAt }).where(and(eq(googleCapabilities.nonce, nonce), isNull(googleCapabilities.consumedAt), gt(googleCapabilities.expiresAt, consumedAt))).returning();
  if (!consumed.length) throw new Error();
}
export async function verifyGoogleProposalCapability(token: string, operation: GoogleOperation): Promise<{ userId: string; label: GoogleAccountLabel; conversationId: string; accountId: string; identityId: string; connectionId: string }> {
  try {
    const { payload } = await jwtVerify(token, capabilityKey(), { issuer: CAPABILITY_ISSUER });
    if (payload.purpose !== "propose" || payload.operation !== operation || typeof payload.sub !== "string" || typeof payload.conversationId !== "string" || typeof payload.nonce !== "string" || typeof payload.accountId !== "string" || typeof payload.accountIdentityId !== "string" || typeof payload.accountVersion !== "number" || typeof payload.label !== "string" || !payload.label || !writes.has(operation)) throw new Error();
    const activeAccount = await findGoogleAccount(payload.sub, payload.label);
    if (!activeAccount || activeAccount.status !== "active" || activeAccount.id !== payload.accountId || activeAccount.identityId !== payload.accountIdentityId || !activeAccount.connectionId || activeAccount.connectionId !== payload.connectionId || googleAccountVersion(activeAccount) !== payload.accountVersion) throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
    await consumeCapabilityNonce(payload.nonce);
    return { userId: payload.sub, label: payload.label, conversationId: payload.conversationId, accountId: payload.accountId, identityId: activeAccount.identityId, connectionId: activeAccount.connectionId };
  } catch (error) { if (error instanceof GoogleAuthorizationError) throw error; throw new GoogleAuthorizationError("INVALID_REQUEST"); }
}
export async function verifyGoogleCapability(token: string, userId: string, label: GoogleAccountLabel, operation: GoogleOperation, input?: unknown): Promise<GoogleAccountBinding> {
  try {
    const { payload } = await jwtVerify(token, capabilityKey(), { issuer: CAPABILITY_ISSUER, subject: userId });
    if (payload.label !== label || !Array.isArray(payload.operations) || !payload.operations.includes(operation)) throw new Error();
    if (writes.has(operation)) {
      if (typeof input !== "object" || input === null || typeof payload.approvedPayloads !== "object" || payload.approvedPayloads === null || (payload.approvedPayloads as Record<string, unknown>)[operation] !== JSON.stringify(input)) throw new Error();
    }
    if (typeof payload.accountId !== "string" || typeof payload.accountIdentityId !== "string" || typeof payload.accountVersion !== "number") throw new Error();
    const activeAccount = await findGoogleAccount(userId, label);
    if (!activeAccount || activeAccount.status !== "active" || activeAccount.id !== payload.accountId || activeAccount.identityId !== payload.accountIdentityId || !activeAccount.connectionId || activeAccount.connectionId !== payload.connectionId || googleAccountVersion(activeAccount) !== payload.accountVersion) throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
    if (typeof payload.nonce !== "string") throw new Error();
    await consumeCapabilityNonce(payload.nonce);
    return { id: payload.accountId, identityId: activeAccount.identityId, connectionId: activeAccount.connectionId };
  } catch (error) {
    if (error instanceof GoogleAuthorizationError) throw error;
    throw new GoogleAuthorizationError(writes.has(operation) ? "CONFIRMATION_REQUIRED" : "INVALID_REQUEST");
  }
}
