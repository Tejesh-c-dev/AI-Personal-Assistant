import "server-only";

import { and, eq, gt, isNull } from "drizzle-orm";
import { findGoogleAccount } from "../auth";
import { getDatabase } from "../db";
import { googleWriteApprovals, type Conversation, type User } from "../db/schema";
import {
  googleBroker,
  ApprovalInvalidatedError,
  GoogleApiError,
  GoogleAuthorizationError,
  GoogleInputValidationError,
  UndispatchedWriteAbort,
  issueGoogleCapability,
  verifyGoogleCapability,
  type GoogleOperation,
} from "../google-api";
import { consumeGoogleWriteApproval, rejectGoogleWriteApproval, resolveUndispatchedApproval, updateGoogleWriteApprovalStatus } from "../google-write-approvals";
import { logEvent, sanitizeErrorCategory } from "../observability";

export interface ConfirmationHandlerResult {
  output: string;
}

export function parseConfirmationCommand(message: string): string | null {
  const match = /^\s*confirm\s+([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\s*$/i.exec(message);
  return match ? match[1] : null;
}

function formatExecutionResult(operation: GoogleOperation, label: string, result: unknown): string {
  switch (operation) {
    case "gmail.send":
      return `✓ Email sent successfully via your '${label}' account.`;
    case "calendar.create": {
      const rec = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
      const summary = typeof rec.summary === "string" ? ` "${rec.summary}"` : "";
      return `✓ Calendar event${summary} created successfully in your '${label}' account.`;
    }
    case "docs.create": {
      const rec = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
      const title = typeof rec.title === "string" ? ` "${rec.title}"` : "";
      const docId = typeof rec.documentId === "string" ? ` (ID: ${rec.documentId})` : "";
      return `✓ Google Document${title}${docId} created successfully in your '${label}' account.`;
    }
    case "docs.insert":
      return `✓ Text successfully inserted into the document in your '${label}' account.`;
    default:
      return `✓ Action (${operation}) completed successfully in your '${label}' account.`;
  }
}

/**
 * Deterministically validates and executes a pending Google write approval.
 *
 * Sequence:
 * 1. Authenticated user and conversation verified (provided in arguments).
 * 2. Look up pending approval in database without consuming it.
 * 3. Validate approval owner, conversation, expiry, and active status.
 * 4. Require selectedAccount to match the approval's exact account label. Reject "both".
 * 5. Atomically consume the approval (single-use).
 * 6. Issue and verify a capability token bound to the exact stored payload and account.
 * 7. Execute the exact payload stored in the database via the broker.
 * 8. Return formatted deterministic result.
 */
interface ConfirmationParams {
  approvalId: string;
  user: User;
  conversation: Conversation;
  selectedAccount?: string;
  signal?: AbortSignal;
}

type ApprovalStatus = "pending" | "approved" | "failed" | "uncertain" | "rejected";

export async function handleConfirmation(params: ConfirmationParams): Promise<ConfirmationHandlerResult> {
  const startedAt = Date.now();
  let approvalStatus: ApprovalStatus | "unavailable" = "unavailable";
  logEvent("info", "approval.confirmation.started", { operation: "approval" });
  try {
    const result = await executeConfirmation(params, (status) => {
      approvalStatus = status;
    });
    logEvent("info", "approval.confirmation.completed", {
      operation: "approval",
      durationMs: Math.max(0, Date.now() - startedAt),
      outcome: "success",
      approvalStatus: "approved",
    });
    return result;
  } catch (error) {
    const failureCategory = sanitizeErrorCategory(error);
    const outcome = failureCategory === "timeout" ? "timeout" : "failure";
    logEvent("warn", "approval.confirmation.completed", {
      operation: "approval",
      durationMs: Math.max(0, Date.now() - startedAt),
      outcome,
      errorCategory: failureCategory,
      approvalStatus,
    });
    throw error;
  }
}

async function executeConfirmation(
  params: ConfirmationParams,
  setApprovalStatus: (status: ApprovalStatus) => void,
): Promise<ConfirmationHandlerResult> {
  const { approvalId, user, conversation, selectedAccount, signal } = params;
  signal?.throwIfAborted();

  // 1. Look up the pending approval without consuming it
  const db = getDatabase();
  const now = new Date();
  const [pending] = await db
    .select()
    .from(googleWriteApprovals)
    .where(
      and(
        eq(googleWriteApprovals.id, approvalId),
        eq(googleWriteApprovals.userId, user.id),
        eq(googleWriteApprovals.conversationId, conversation.id),
        eq(googleWriteApprovals.status, "pending"),
        isNull(googleWriteApprovals.consumedAt),
        gt(googleWriteApprovals.expiresAt, now),
      ),
    )
    .limit(1);

  if (!pending) {
    throw new Error("This approval has expired, already been used, or does not exist for this conversation.");
  }

  // 2. Reject "both" for write confirmations (HLD §5.3, §7.2)
  if (selectedAccount === "both") {
    throw new Error(`Write confirmations cannot be executed with 'both' selected. Please switch to the '${pending.accountLabel}' account.`);
  }

  // 3. Require selected account to match approval's exact account label
  if (selectedAccount && selectedAccount.trim().toLowerCase() !== pending.accountLabel.trim().toLowerCase()) {
    throw new Error(
      `Account mismatch: This operation was approved for the '${pending.accountLabel}' account, but '${selectedAccount}' is currently selected. Please switch accounts to confirm.`,
    );
  }

  // 4. Validate account status and identity
  const account = await findGoogleAccount(user.id, pending.accountLabel);
  const target = { id: pending.id, userId: user.id, conversationId: conversation.id };
  async function rejectIfReconnected(): Promise<never> {
    if (await rejectGoogleWriteApproval({ ...target, onlyIfReconnected: true })) {
      setApprovalStatus("rejected");
      throw new ApprovalInvalidatedError();
    }
    throw new Error("This approval is no longer available.");
  }
  if (!account || account.id !== pending.googleAccountId || !pending.identityId || !pending.connectionId) {
    throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
  }
  if (account.identityId !== pending.identityId || account.connectionId !== pending.connectionId) {
    return rejectIfReconnected();
  }
  if (account.status !== "active") throw new GoogleAuthorizationError("RECONNECT_REQUIRED");

  // 5. Atomically consume the approval
  signal?.throwIfAborted();
  const consumed = await consumeGoogleWriteApproval(target);
  // A reconnect may have won the race after the first account check.
  if (!consumed) return rejectIfReconnected();

  const binding = { id: consumed.accountId, identityId: consumed.identityId, connectionId: consumed.connectionId };
  const operation = consumed.operation;
  let executionStarted = false;
  try {
    signal?.throwIfAborted();
    // The capability is bound to the exact payload consumed from storage.
    const capability = await issueGoogleCapability(
      user.id,
      consumed.label,
      [operation],
      300,
      { [operation]: JSON.stringify(consumed.payload) },
      binding,
    );
    await verifyGoogleCapability(capability, user.id, consumed.label, operation, consumed.payload);

    // Invoke the broker with the exact stored payload. Once invoked, failures may be ambiguous.
    signal?.throwIfAborted();
    executionStarted = true;
    let rawResult: unknown;
    switch (operation) {
      case "gmail.send": {
        const input = consumed.payload as { to?: string; subject?: string; body?: string };
        rawResult = await googleBroker.sendGmail(
          user.id,
          consumed.label,
          {
            to: String(input.to ?? ""),
            subject: String(input.subject ?? ""),
            body: String(input.body ?? ""),
          },
          binding,
          signal,
        );
        break;
      }

      case "calendar.create": {
        const input = consumed.payload as { event?: Record<string, unknown>; calendarId?: string };
        rawResult = await googleBroker.createCalendarEvent(
          user.id,
          consumed.label,
          (input.event ?? {}) as Record<string, unknown>,
          input.calendarId ? String(input.calendarId) : "primary",
          binding,
          signal,
        );
        break;
      }

      case "docs.create": {
        const input = consumed.payload as { title?: string };
        rawResult = await googleBroker.createDocument(
          user.id,
          consumed.label,
          String(input.title ?? "Untitled Document"),
          binding,
          signal,
        );
        break;
      }

      case "docs.insert": {
        const input = consumed.payload as { documentId?: string; text?: string };
        rawResult = await googleBroker.insertDocumentText(
          user.id,
          consumed.label,
          String(input.documentId ?? ""),
          String(input.text ?? ""),
          binding,
          signal,
        );
        break;
      }

      default:
        throw new Error(`Unsupported write operation: ${operation}`);
    }
    const output = formatExecutionResult(operation, consumed.label, rawResult);
    await updateGoogleWriteApprovalStatus({ id: approvalId, userId: user.id, conversationId: conversation.id, status: "approved", result: output });
    setApprovalStatus("approved");
    return { output };
  } catch (error) {
    // GoogleInputValidationError means the stored payload is invalid; execution never reached Google.
    // Mark as "failed" (not "uncertain") and rethrow so API routes can return HTTP 400.
    if (error instanceof GoogleInputValidationError) {
      await updateGoogleWriteApprovalStatus({ id: approvalId, userId: user.id, conversationId: conversation.id, status: "failed" });
      setApprovalStatus("failed");
      throw error;
    }
    // Broker entry precedes OAuth refresh and the final connection check. Only
    // known pre-dispatch failures may release a claim for manual confirmation.
    const tokenFailure = error instanceof GoogleApiError && error.operation === "oauth.token" && !error.mayHaveExecuted;
    const cancelledBeforeDispatch = error instanceof UndispatchedWriteAbort;
    if (!executionStarted || cancelledBeforeDispatch || tokenFailure || error instanceof GoogleAuthorizationError) {
      const retryable = error instanceof GoogleApiError ? error.retryable && !error.mayHaveExecuted
        : error instanceof GoogleAuthorizationError ? error.code === "RECONNECT_REQUIRED"
        : cancelledBeforeDispatch || !executionStarted;
      const status = await resolveUndispatchedApproval({ ...target, claimedAt: consumed.claimedAt, retryable });
      if (status === "rejected") {
        setApprovalStatus(status);
        throw new ApprovalInvalidatedError();
      }
      if (status === "pending" || status === "failed") setApprovalStatus(status);
      throw error;
    }
    if (error instanceof GoogleApiError) {
      const status = error.mayHaveExecuted ? "uncertain" : "failed";
      await updateGoogleWriteApprovalStatus({ id: approvalId, userId: user.id, conversationId: conversation.id, status });
      setApprovalStatus(status);
      throw new Error("CONFIRMATION_EXECUTION_FAILED");
    }
    await updateGoogleWriteApprovalStatus({ ...target, status: "uncertain" });
    setApprovalStatus("uncertain");
    throw new Error("CONFIRMATION_EXECUTION_FAILED");
  }
}
