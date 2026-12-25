import "server-only";

import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { getDatabase } from "./db";
import { googleAccounts, googleWriteApprovals } from "./db/schema";
import type { GoogleAccountLabel, GoogleOperation } from "./google-api";
import { logEvent } from "./observability";

export async function createGoogleWriteApproval(input: { userId: string; conversationId: string; label: GoogleAccountLabel; googleAccountId: string; identityId: string; connectionId: string; operation: GoogleOperation; payload: unknown; displayDetails?: Record<string, string> }) {
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
  const [approval] = await getDatabase().insert(googleWriteApprovals).values({
    userId: input.userId, conversationId: input.conversationId, accountLabel: input.label,
    googleAccountId: input.googleAccountId, identityId: input.identityId, connectionId: input.connectionId,
    operation: input.operation, payload: JSON.stringify(input.payload),
    displayDetails: JSON.stringify(input.displayDetails ?? {}), expiresAt,
  }).returning();
  return { approvalId: approval.id, expiresAt: expiresAt.toISOString() };
}

export async function consumeGoogleWriteApproval(input: { id: string; userId: string; conversationId: string }) {
  const now = new Date();
  const a = googleWriteApprovals;
  const [approval] = await getDatabase().update(a).set({ consumedAt: now, status: "confirming" }).where(and(
    eq(a.id, input.id), eq(a.userId, input.userId), eq(a.conversationId, input.conversationId),
    eq(a.status, "pending"), isNull(a.consumedAt), gt(a.expiresAt, now),
    sql`exists (select 1 from ${googleAccounts}
      where ${googleAccounts.userId} = ${a.userId} and ${googleAccounts.id} = ${a.googleAccountId}
        and ${googleAccounts.label} = ${a.accountLabel} and ${googleAccounts.status} = 'active'
        and ${googleAccounts.identityId} = ${a.identityId} and ${googleAccounts.connectionId} = ${a.connectionId})`,
  )).returning();
  if (!approval?.accountLabel || !approval.identityId || !approval.connectionId) return null;
  let payload: unknown;
  try { payload = JSON.parse(approval.payload); } catch {
    await updateGoogleWriteApprovalStatus({ ...input, status: "failed" });
    return null;
  }
  if (typeof approval.googleAccountId !== "string" || !approval.googleAccountId) {
    await updateGoogleWriteApprovalStatus({ ...input, status: "failed" });
    return null;
  }
  return { claimedAt: now, label: approval.accountLabel, accountId: approval.googleAccountId, identityId: approval.identityId,
    connectionId: approval.connectionId, operation: approval.operation as GoogleOperation, payload };
}

const reconnected = sql`exists (select 1 from ${googleAccounts}
  where ${googleAccounts.userId} = ${googleWriteApprovals.userId}
    and ${googleAccounts.id} = ${googleWriteApprovals.googleAccountId}
    and (${googleAccounts.identityId} <> ${googleWriteApprovals.identityId}
      or ${googleAccounts.connectionId} <> ${googleWriteApprovals.connectionId}))`;

// Only the claimant may release its own attempt, and only before a write could
// have reached Google. A later confirmation must obtain a new capability nonce.
export async function resolveUndispatchedApproval(input: {
  id: string; userId: string; conversationId: string; claimedAt: Date; retryable: boolean;
}) {
  const a = googleWriteApprovals;
  const reopen = sql`${input.retryable} and ${a.expiresAt} > now() and not ${reconnected}`;
  const [row] = await getDatabase().update(a).set({
    status: sql`case when ${reconnected} then 'rejected' when ${reopen} then 'pending' else 'failed' end`,
    consumedAt: sql`case when ${reopen} then null else ${a.consumedAt} end`,
  }).where(and(
    eq(a.id, input.id), eq(a.userId, input.userId), eq(a.conversationId, input.conversationId),
    eq(a.status, "confirming"), eq(a.consumedAt, input.claimedAt),
  )).returning();
  return row?.status ?? null;
}

export async function rejectGoogleWriteApproval(input: { id: string; userId: string; conversationId: string; onlyIfReconnected?: boolean }) {
  const now = new Date();
  const a = googleWriteApprovals;
  const [approval] = await getDatabase().update(googleWriteApprovals)
    .set({ status: "rejected", consumedAt: now })
    .where(and(
      eq(a.id, input.id), eq(a.userId, input.userId), eq(a.conversationId, input.conversationId),
      eq(a.status, "pending"), isNull(a.consumedAt), gt(a.expiresAt, now),
      input.onlyIfReconnected ? reconnected : undefined,
    ))
    .returning();
  logEvent(approval ? "info" : "warn", "approval.rejected", {
    operation: "approval",
    outcome: approval ? "success" : "failure",
    approvalStatus: approval ? "rejected" : "unavailable",
  });
  return approval ?? null;
}

export async function updateGoogleWriteApprovalStatus(input: { id: string; userId: string; conversationId: string; status: "approved" | "failed" | "uncertain"; result?: string }) {
  const [approval] = await getDatabase().update(googleWriteApprovals)
    .set({ status: input.status, ...(input.result ? { result: input.result } : {}) })
    .where(and(eq(googleWriteApprovals.id, input.id), eq(googleWriteApprovals.userId, input.userId), eq(googleWriteApprovals.conversationId, input.conversationId), eq(googleWriteApprovals.status, "confirming")))
    .returning();
  return approval ?? null;
}

export async function listGoogleWriteApprovals(input: { userId: string; conversationId: string }) {
  const rows = await getDatabase().select({ id: googleWriteApprovals.id, account: googleWriteApprovals.accountLabel, operation: googleWriteApprovals.operation, displayDetails: googleWriteApprovals.displayDetails, expiresAt: googleWriteApprovals.expiresAt, status: googleWriteApprovals.status, result: googleWriteApprovals.result })
    .from(googleWriteApprovals)
    .where(and(eq(googleWriteApprovals.userId, input.userId), eq(googleWriteApprovals.conversationId, input.conversationId)))
    .orderBy(desc(googleWriteApprovals.createdAt));
  return rows.map((row) => {
    let details: Record<string, string> = {};
    try {
      const decoded: unknown = JSON.parse(row.displayDetails);
      if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) details = decoded as Record<string, string>;
    } catch { /* Malformed optional presentation metadata is omitted. */ }
    const expired = row.status === "pending" && row.expiresAt <= new Date();
    return { approvalId: row.id, account: row.account, operation: row.operation, details, expiresAt: row.expiresAt.toISOString(), status: expired ? "expired" : row.status, result: row.result };
  });
}
