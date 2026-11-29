import "server-only";

import { createHash } from "node:crypto";

import { jwtVerify, createRemoteJWKSet } from "jose";
import type { NextResponse } from "next/server";

import {
  consumeOAuthTransaction,
  createOAuthTransaction,
  createSession,
  getGoogleConfig,
  randomToken,
  setSessionCookie,
  upsertGoogleUser,
  saveGoogleAccount,
} from "./auth";
import { encryptGoogleRefreshToken } from "./google-token-crypto";
import { GoogleApiError } from "./google-api";
import { logEvent, type OperationOutcome } from "./observability";

export const GOOGLE_OAUTH_TIMEOUTS = {
  tokenExchangeMs: 10_000,
  revokeMs: 5_000,
} as const;

function logOAuthOutcome(
  event: string,
  startedAt: number,
  outcome: OperationOutcome,
  errorCategory?: "authorization" | "invalid_response" | "network_error" | "timeout" | "upstream_auth" | "upstream_error",
  statusCode?: number,
) {
  logEvent(outcome === "success" ? "info" : outcome === "failure" ? "error" : "warn", event, {
    operation: "oauth.token",
    durationMs: Math.max(0, Date.now() - startedAt),
    outcome,
    ...(errorCategory ? { errorCategory } : {}),
    ...(statusCode ? { statusCode } : {}),
  });
}

function createOAuthTimeoutSignal(timeoutMs: number, callerSignal?: AbortSignal) {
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

const GOOGLE_AUTHORIZATION_ENDPOINT =
  "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOCATION_ENDPOINT = "https://oauth2.googleapis.com/revoke";
const GOOGLE_ISSUER = "https://accounts.google.com";
const GOOGLE_JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs"),
);

export const GOOGLE_INITIAL_SCOPES = ["openid", "email", "profile"] as const;

export const GOOGLE_ACCOUNT_SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/drive.readonly",
] as const;

function codeChallenge(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier).digest("base64url");
}

export async function beginGoogleAuthorization(
  additionalScopes: readonly string[] = [],
  transactionContext: {
    operation?: "login" | "connect";
    initiatingUserId?: string;
    accountLabel?: string;
  } = {},
): Promise<{ url: string; state: string }> {
  const { clientId, redirectUri } = getGoogleConfig();

  const state = randomToken();
  const nonce = randomToken();
  const codeVerifier = randomToken(48);

  await createOAuthTransaction({
    state,
    nonce,
    codeVerifier,
    ...transactionContext,
  });

  const url = new URL(GOOGLE_AUTHORIZATION_ENDPOINT);

  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");

  url.searchParams.set(
    "scope",
    [...GOOGLE_INITIAL_SCOPES, ...additionalScopes].join(" "),
  );

  if (additionalScopes.length > 0) {
    url.searchParams.set("include_granted_scopes", "true");
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
  }

  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", codeChallenge(codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");

  return {
    url: url.toString(),
    state,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function completeGoogleAuthorization(
  response: NextResponse,
  state: string,
  code: string,
  callerSignal?: AbortSignal,
) {
  const transaction = await consumeOAuthTransaction(state);

  if (!transaction) {
    throw new Error("The OAuth state is invalid or expired.");
  }

  if (
    transaction.operation !== "login" &&
    transaction.operation !== "connect"
  ) {
    throw new Error("The OAuth operation is invalid.");
  }

  if (
    transaction.operation === "connect" &&
    (!transaction.initiatingUserId ||
      !transaction.accountLabel)
  ) {
    throw new Error("The OAuth connection transaction is invalid.");
  }

  const { clientId, clientSecret, redirectUri } = getGoogleConfig();

  const timeoutHandle = createOAuthTimeoutSignal(
    GOOGLE_OAUTH_TIMEOUTS.tokenExchangeMs,
    callerSignal,
  );
  const tokenExchangeStartedAt = Date.now();
  logEvent("info", "google.oauth.token_exchange.started", { operation: "oauth.token" });
  let tokenResponse: Response;
  let tokenPayload: unknown;
  try {
    try {
      tokenResponse = await fetch(GOOGLE_TOKEN_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          code_verifier: transaction.codeVerifier,
          grant_type: "authorization_code",
          redirect_uri: redirectUri,
        }),
        signal: timeoutHandle.signal,
      });
    } catch (error) {
      if (timeoutHandle.didTimeout()) {
        logOAuthOutcome("google.oauth.token_exchange.completed", tokenExchangeStartedAt, "timeout", "timeout");
        throw new GoogleApiError({
          category: "TIMEOUT",
          retryable: true,
          mayHaveExecuted: false,
          operation: "oauth.token",
          message: "Google authorization token exchange timed out.",
        });
      }
      if (callerSignal?.aborted) {
        logOAuthOutcome("google.oauth.token_exchange.completed", tokenExchangeStartedAt, "cancellation");
        throw callerSignal.reason ?? error;
      }
      logOAuthOutcome("google.oauth.token_exchange.completed", tokenExchangeStartedAt, "failure", "network_error");
      throw new GoogleApiError({
        category: "NETWORK_ERROR",
        retryable: true,
        mayHaveExecuted: false,
        operation: "oauth.token",
        message: "Google authorization could not be completed.",
      });
    }

    tokenPayload = await tokenResponse.json().catch(() => null);
  } finally {
    timeoutHandle.cleanup();
  }

  if (
    !tokenResponse.ok ||
    !isRecord(tokenPayload) ||
    typeof tokenPayload.id_token !== "string" ||
    (transaction.operation === "connect" &&
      typeof tokenPayload.refresh_token !== "string")
  ) {
    logOAuthOutcome(
      "google.oauth.token_exchange.completed",
      tokenExchangeStartedAt,
      "failure",
      !tokenResponse.ok
        ? tokenResponse.status === 401 ? "upstream_auth" : "upstream_error"
        : "invalid_response",
      tokenResponse.status,
    );
    throw new Error("Google authorization could not be completed.");
  }
  logOAuthOutcome(
    "google.oauth.token_exchange.completed",
    tokenExchangeStartedAt,
    "success",
    undefined,
    tokenResponse.status,
  );

  const { payload } = await jwtVerify(tokenPayload.id_token, GOOGLE_JWKS, {
    issuer: GOOGLE_ISSUER,
    audience: clientId,
  });

  if (
    payload.nonce !== transaction.nonce ||
    typeof payload.sub !== "string" ||
    typeof payload.email !== "string" ||
    payload.email_verified !== true
  ) {
    throw new Error("Google identity validation failed.");
  }

  if (transaction.operation === "connect") {
    const grantedScopes =
      typeof tokenPayload.scope === "string"
        ? tokenPayload.scope.split(/\s+/).filter(Boolean)
        : [...GOOGLE_ACCOUNT_SCOPES];

    await saveGoogleAccount({
      userId: transaction.initiatingUserId!,
      label: transaction.accountLabel!,
      googleSubject: payload.sub,
      email: payload.email,
      refreshTokenCiphertext: encryptGoogleRefreshToken(
        tokenPayload.refresh_token as string,
      ),
      grantedScopes,
    });

    return;
  }

  const user = await upsertGoogleUser({
    googleSubject: payload.sub,
    email: payload.email,
    name:
      typeof payload.name === "string" && payload.name
        ? payload.name
        : payload.email,
    picture: typeof payload.picture === "string" ? payload.picture : undefined,
  });

  const sessionToken = await createSession(user.id);

  setSessionCookie(response, sessionToken);
}

export async function revokeGoogleToken(
  token: string,
  callerSignal?: AbortSignal,
): Promise<void> {
  const { clientId } = getGoogleConfig();
  const timeoutHandle = createOAuthTimeoutSignal(
    GOOGLE_OAUTH_TIMEOUTS.revokeMs,
    callerSignal,
  );
  const revokeStartedAt = Date.now();
  logEvent("info", "google.oauth.token_revocation.started", { operation: "oauth.token" });

  try {
    let response: Response;
    try {
      response = await fetch(GOOGLE_REVOCATION_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          token,
          client_id: clientId,
        }),
        signal: timeoutHandle.signal,
      });
    } catch (error) {
      if (timeoutHandle.didTimeout()) {
        logOAuthOutcome("google.oauth.token_revocation.completed", revokeStartedAt, "timeout", "timeout");
        throw new GoogleApiError({
          category: "TIMEOUT",
          retryable: false,
          mayHaveExecuted: false,
          message: "Google token revocation timed out.",
        });
      }
      if (callerSignal?.aborted) {
        logOAuthOutcome("google.oauth.token_revocation.completed", revokeStartedAt, "cancellation");
        throw callerSignal.reason ?? error;
      }
      logOAuthOutcome("google.oauth.token_revocation.completed", revokeStartedAt, "failure", "network_error");
      throw new GoogleApiError({
        category: "NETWORK_ERROR",
        retryable: false,
        mayHaveExecuted: false,
        message: "Google token revocation failed.",
      });
    }

    if (!response.ok) {
      logOAuthOutcome(
        "google.oauth.token_revocation.completed",
        revokeStartedAt,
        "failure",
        response.status === 401 ? "upstream_auth" : "upstream_error",
        response.status,
      );
      throw new Error("Google token revocation failed.");
    }
    logOAuthOutcome("google.oauth.token_revocation.completed", revokeStartedAt, "success", undefined, response.status);
  } finally {
    timeoutHandle.cleanup();
  }
}
