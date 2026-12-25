import "server-only";

import { eq } from "drizzle-orm";
import { CompactEncrypt, compactDecrypt } from "jose";
import { getDatabase } from "./db";
import { githubConnections } from "./db/schema";

function encryptionKey() {
  const encoded = process.env.GITHUB_TOKEN_ENCRYPTION_KEY ?? "";
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded) {
    throw new Error("GitHub encryption key unavailable");
  }
  return key;
}

export async function saveGitHubToken(userId: string, token: string) {
  const tokenCiphertext = await new CompactEncrypt(Buffer.from(token))
    .setProtectedHeader({ alg: "dir", enc: "A256GCM", kid: userId })
    .encrypt(encryptionKey());
  await getDatabase().insert(githubConnections).values({ userId, tokenCiphertext })
    .onConflictDoUpdate({ target: githubConnections.userId, set: { tokenCiphertext } });
}

export async function readGitHubToken(userId: string) {
  const [row] = await getDatabase().select().from(githubConnections)
    .where(eq(githubConnections.userId, userId)).limit(1);
  if (!row) return null;
  const { plaintext, protectedHeader } = await compactDecrypt(row.tokenCiphertext, encryptionKey(), {
    keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
  });
  if (protectedHeader.kid !== userId) throw new Error("GitHub connection mismatch");
  return new TextDecoder().decode(plaintext);
}

export async function removeGitHubToken(userId: string) {
  await getDatabase().delete(githubConnections).where(eq(githubConnections.userId, userId));
}
