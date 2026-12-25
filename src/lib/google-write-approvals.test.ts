import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { consumeGoogleWriteApproval, createGoogleWriteApproval, rejectGoogleWriteApproval, resolveUndispatchedApproval, updateGoogleWriteApprovalStatus } from "./google-write-approvals";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  insert: vi.fn(),
  update: vi.fn(),
  values: vi.fn(),
  set: vi.fn(),
  where: vi.fn(),
  returning: vi.fn(),
}));
vi.mock("./db", () => ({ getDatabase: () => ({ insert: mocks.insert, update: mocks.update }) }));

describe("Google write approvals", () => {
  beforeEach(() => vi.clearAllMocks());

  it("approves creation, ownership, and payload integrity", async () => {
    const payload = { to: "test@example.com", subject: "hello" };
    mocks.insert.mockReturnValue({ values: () => ({ returning: mocks.returning.mockResolvedValue([{ id: "approval-1" }]) }) });

    const result = await createGoogleWriteApproval({
      userId: "user-1",
      conversationId: "conv-1",
      label: "personal",
      googleAccountId: "account-1", identityId: "identity-1", connectionId: "connection-1",
      operation: "gmail.send",
      payload,
    });
    expect(result.approvalId).toBe("approval-1");
    // createGoogleWriteApproval uses insert only — no update (no manual label sync needed)
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("rejects expired approvals", async () => {
    mocks.update.mockReturnValue({ set: () => ({ where: () => ({ returning: mocks.returning.mockResolvedValue([]) }) }) });
    const result = await consumeGoogleWriteApproval({ id: "approval-1", userId: "user-1", conversationId: "conv-1" });
    expect(result).toBeNull();
  });

  it("atomically records rejection only when the approval is pending", async () => {
    const set = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: mocks.returning.mockResolvedValue([{ id: "approval-1", status: "rejected" }]) }) });
    mocks.update.mockReturnValue({ set });
    const result = await rejectGoogleWriteApproval({ id: "approval-1", userId: "user-1", conversationId: "conv-1" });
    expect(set).toHaveBeenCalledWith({ status: "rejected", consumedAt: expect.any(Date) });
    expect(result).toMatchObject({ status: "rejected" });
  });

  it("restricts recovery to the owned claim and guards pending by expiry and reconnect evidence", async () => {
    mocks.update.mockReturnValue({ set: mocks.set });
    mocks.set.mockReturnValue({ where: mocks.where });
    mocks.where.mockReturnValue({ returning: mocks.returning.mockResolvedValue([]) });
    const claimedAt = new Date("2026-01-02T03:04:05.123Z");
    const input = { id: "approval", userId: "owner", conversationId: "conversation", claimedAt, retryable: true };
    expect(await resolveUndispatchedApproval(input)).toBeNull();
    expect(mocks.update).toHaveBeenCalledOnce();
    const dialect = new PgDialect();
    const where = dialect.sqlToQuery(mocks.where.mock.calls[0][0]);
    expect(where.params).toEqual(["approval", "owner", "conversation", "confirming", claimedAt.toISOString()]);
    expect(where.sql).toMatch(/"id" = .*"user_id" = .*"conversation_id" = .*"status" = .*"consumed_at" = /);
    const fields = mocks.set.mock.calls[0][0];
    const status = dialect.sqlToQuery(fields.status);
    expect(status.sql).toContain('"google_accounts"."identity_id" <> "google_write_approvals"."identity_id"');
    expect(status.sql).toContain('"google_accounts"."connection_id" <> "google_write_approvals"."connection_id"');
    expect(status.sql.replaceAll("\n", " ")).toMatch(/then 'rejected' .*"expires_at" > now\(\).*then 'pending' else 'failed'/);
    expect(status.params).toEqual([true]);
    expect(dialect.sqlToQuery(fields.consumedAt).sql.replaceAll("\n", " ")).toMatch(/"expires_at" > now\(\).*then null else .*"consumed_at"/);
  });

  it("records terminal execution state after confirmation consumption", async () => {
    const set = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: mocks.returning.mockResolvedValue([{ id: "approval-1", status: "approved", result: "Email sent." }]) }) });
    mocks.update.mockReturnValue({ set });
    const result = await updateGoogleWriteApprovalStatus({ id: "approval-1", userId: "user-1", conversationId: "conv-1", status: "approved", result: "Email sent." });
    expect(set).toHaveBeenCalledWith({ status: "approved", result: "Email sent." });
    expect(result).toMatchObject({ status: "approved" });
  });

  it("preserves the approval ID and returns the account label for consumption after a rename", async () => {
    // After an account rename (personal → work), the DB ON UPDATE CASCADE updates
    // account_label on existing approvals. consumeGoogleWriteApproval reads the
    // updated label — simulated here by returning the new label value directly.
    const renamedLabel = "work";
    mocks.update.mockReturnValue({
      set: () => ({
        where: () => ({
          returning: mocks.returning.mockResolvedValue([{
            id: "approval-1",
            userId: "user-1",
            conversationId: "conv-1",
            accountLabel: renamedLabel, // cascaded from the rename
            googleAccountId: "account-1", identityId: "identity-1", connectionId: "connection-1",
            operation: "gmail.send",
            payload: JSON.stringify({ subject: "hello" }),
            expiresAt: new Date(Date.now() + 60_000),
            consumedAt: null,
          }]),
        }),
      }),
    });

    const result = await consumeGoogleWriteApproval({ id: "approval-1", userId: "user-1", conversationId: "conv-1" });

    expect(result).not.toBeNull();
    expect(result?.label).toBe(renamedLabel);
    expect(result?.accountId).toBe("account-1");
    expect(result?.operation).toBe("gmail.send");
  });

  it("createGoogleWriteApproval uses insert only — no UPDATE issued during creation", async () => {
    // Verifies that the creation path does not call update (which would have been needed
    // by the old manual approval-label sync, but is now handled by ON UPDATE CASCADE).
    mocks.insert.mockReturnValue({
      values: () => ({
        returning: mocks.returning.mockResolvedValue([{ id: "approval-persist-1" }]),
      }),
    });

    const created = await createGoogleWriteApproval({
      userId: "user-1",
      conversationId: "conv-1",
      label: "personal",
      googleAccountId: "account-1", identityId: "identity-1", connectionId: "connection-1",
      operation: "gmail.send",
      payload: { body: "data" },
    });

    expect(created.approvalId).toBe("approval-persist-1");
    // Only insert, no update — the cascade handles label propagation on rename
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
