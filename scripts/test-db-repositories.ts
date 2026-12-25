import { getConversation, listConversations } from "../src/lib/conversations";
import { Client } from "pg";
import { validateTestUrl, verifyTestDatabase } from "./test-db-identity.mjs";
import { findGoogleAccount, markGoogleAccountRevoked, saveGoogleAccount } from "../src/lib/auth";
import { GoogleAuthorizationError, issueGoogleCapability, verifyGoogleCapability } from "../src/lib/google-api";
import { consumeGoogleWriteApproval, rejectGoogleWriteApproval, resolveUndispatchedApproval } from "../src/lib/google-write-approvals";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name} for repository integration checks.`);
  return value;
}

async function main() {
  const url = required("TEST_DATABASE_URL_UNPOOLED");
  validateTestUrl(url);
  const guard = new Client({ connectionString: url });
  await guard.connect();
  try {
    await verifyTestDatabase(guard, url);
  } finally {
    await guard.end();
  }
  process.env.DATABASE_URL = url;
  process.env.GOOGLE_CAPABILITY_SECRET = "synthetic_test_capability_secret_at_least_32_chars";
  const userA = required("DB_TEST_USER_A");
  const userB = required("DB_TEST_USER_B");
  const conversationA = required("DB_TEST_CONVERSATION_A");
  const conversationB = required("DB_TEST_CONVERSATION_B");
  const accountA = required("DB_TEST_ACCOUNT_A");
  const accountB = required("DB_TEST_ACCOUNT_B");
  const approval = required("DB_TEST_APPROVAL");
  const approvalPayload = JSON.parse(required("DB_TEST_APPROVAL_PAYLOAD")) as unknown;

  if (await getConversation(conversationB, userA) !== null) throw new Error("Repository returned User B conversation to User A.");
  if ((await listConversations(userA)).some((row) => row.id === conversationB)) throw new Error("Conversation list included User B data for User A.");
  if ((await getConversation(conversationA, userA)) === null) throw new Error("Repository failed to return User A's own conversation.");
  console.log("Repository conversation ownership: own conversation visible; other user's conversation hidden.");

  const aAccount = await findGoogleAccount(userA, "personal");
  const bAccountFromA = await findGoogleAccount(userA, "official");
  if (!aAccount || aAccount.id !== accountA || bAccountFromA !== null) throw new Error("Account repository did not enforce authenticated owner and account label scope.");
  const bAccount = await findGoogleAccount(userB, "official");
  if (!bAccount || bAccount.id !== accountB) throw new Error("Account repository failed to resolve User B's own label.");
  console.log("Repository account ownership: labels resolve only within the supplied authenticated user.");

  try {
    await issueGoogleCapability(userA, "official", ["gmail.search"]);
    throw new Error("User A issued a capability for User B's account label.");
  } catch (error) {
    if (!(error instanceof GoogleAuthorizationError) || error.code !== "RECONNECT_REQUIRED") throw error;
  }
  const ownCapability = await issueGoogleCapability(userA, "personal", ["gmail.search"], 60, {}, aAccount);
  await verifyGoogleCapability(ownCapability, userA, "personal", "gmail.search");
  console.log("Capability authorization: cross-user label rejected; own account capability verified and nonce consumed.");

  const wrongOwner = await consumeGoogleWriteApproval({ id: approval, userId: userB, conversationId: conversationA });
  const wrongConversation = await consumeGoogleWriteApproval({ id: approval, userId: userA, conversationId: conversationB });
  if (wrongOwner !== null || wrongConversation !== null) throw new Error("Approval repository accepted wrong owner or conversation.");
  const consumed = await consumeGoogleWriteApproval({ id: approval, userId: userA, conversationId: conversationA });
  if (!consumed || consumed.accountId !== accountA || consumed.label !== "personal" || JSON.stringify(consumed.payload) !== JSON.stringify(approvalPayload)) throw new Error("Approval repository failed to consume the rightful owner's exact stored approval payload.");
  if (await consumeGoogleWriteApproval({ id: approval, userId: userA, conversationId: conversationA }) !== null) throw new Error("Approval repository accepted replay.");
  console.log("Approval repository: wrong owner/conversation rejected; exact stored payload consumed once; replay rejected.");

  const original = { id: approval, userId: userA, conversationId: conversationA };
  const recovery = { ...original, claimedAt: consumed.claimedAt, retryable: true };
  if (await resolveUndispatchedApproval({ ...recovery, userId: userB }) ||
      await resolveUndispatchedApproval({ ...recovery, conversationId: conversationB }) ||
      await resolveUndispatchedApproval({ ...recovery, claimedAt: new Date(0) })) {
    throw new Error("An unrelated claim reopened an approval.");
  }
  if (await resolveUndispatchedApproval(recovery) !== "pending" || await resolveUndispatchedApproval(recovery)) {
    throw new Error("Pre-dispatch recovery must succeed exactly once.");
  }
  const attempts = await Promise.all([consumeGoogleWriteApproval(original), consumeGoogleWriteApproval(original)]);
  const [retry, duplicate] = attempts.filter((attempt) => attempt !== null);
  if (!retry || duplicate) throw new Error("Concurrent retry must have exactly one claimant.");

  const target = { userId: userA, conversationId: conversationA, id: required("DB_TEST_RECONNECT_APPROVAL") };
  const mismatch = { ...target, onlyIfReconnected: true };
  if (await rejectGoogleWriteApproval(mismatch)) throw new Error("Rejected a matching connection.");
  await saveGoogleAccount({
    userId: userA, label: "personal", googleSubject: "synthetic-replacement-" + userA,
    email: "replacement@example.test", refreshTokenCiphertext: "synthetic", grantedScopes: aAccount.grantedScopes,
  });
  await markGoogleAccountRevoked(userA, "personal", accountA, aAccount.connectionId);
  const replacement = await findGoogleAccount(userA, "personal");
  if (!replacement || replacement.status !== "active" || replacement.id !== accountA ||
      replacement.connectionId === aAccount.connectionId || replacement.identityId === aAccount.identityId) {
    throw new Error("Replacement connection was not isolated from stale revocation.");
  }
  if (await resolveUndispatchedApproval({ ...recovery, claimedAt: retry.claimedAt }) !== "rejected" ||
      await consumeGoogleWriteApproval(original)) {
    throw new Error("A reconnect after a claim must retire the approval.");
  }
  const [confirm, reject, competingReject] = await Promise.all([
    consumeGoogleWriteApproval(target), rejectGoogleWriteApproval(mismatch), rejectGoogleWriteApproval(mismatch),
  ]);
  if (confirm || [reject, competingReject].filter((row) => row?.status === "rejected").length !== 1 ||
      await consumeGoogleWriteApproval(target)) throw new Error("Stale approval did not retire exactly once.");
  console.log("Reconnect: stale revocation ignored; stale approval rejected once under concurrent confirmation.");
}

main().catch((error: unknown) => {
  console.error(`Database repository integration failed: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
});
