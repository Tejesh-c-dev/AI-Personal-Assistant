import "server-only";

import { and, asc, desc, eq, sql } from "drizzle-orm";

import { getDatabase, getTransactionalDatabase } from "./db";
import { conversations, messages, type Conversation, type Message } from "./db/schema";
import {
  HISTORY_OMISSION_MARKER,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_MESSAGE_CHARS,
} from "./adk/history-limits";

export const BOTH_SENTINEL = "both" as const;
export type Account = string;

export function isAccount(value: unknown): value is Account {
  if (typeof value !== "string" || !value.trim()) return false;
  if (value === BOTH_SENTINEL) return true;
  // Any valid account label: 1-50 chars, lowercase letters/digits/hyphens/spaces
  return /^[a-z0-9 \-]{1,50}$/.test(value.trim().toLowerCase());
}

export const MESSAGE_ROLE_VALUES = ["user", "assistant"] as const;
export type MessageRole = (typeof MESSAGE_ROLE_VALUES)[number];

export type ConversationSummary = Pick<Conversation, "id" | "sessionId" | "title" | "account" | "createdAt" | "updatedAt">;

export function isMessageRole(value: unknown): value is MessageRole {
  return typeof value === "string" && MESSAGE_ROLE_VALUES.includes(value as MessageRole);
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function createConversationTitle(content: string): string {
  const normalized = content.trim().replace(/\s+/g, " ");
  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

export async function listConversations(userId: string): Promise<ConversationSummary[]> {
  const db = getDatabase();
  return db
    .select({
      id: conversations.id,
      sessionId: conversations.sessionId,
      title: conversations.title,
      account: conversations.account,
      createdAt: conversations.createdAt,
      updatedAt: conversations.updatedAt,
    })
    .from(conversations)
    .where(eq(conversations.userId, userId))
    .orderBy(desc(conversations.updatedAt));
}

export async function getConversation(id: string, userId: string): Promise<{ conversation: Conversation; messages: Message[] } | null> {
  const db = getDatabase();
  const [conversation] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId)))
    .limit(1);
  if (!conversation) {
    return null;
  }

  const conversationMessages = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, id))
    .orderBy(asc(messages.createdAt));

  return { conversation, messages: conversationMessages };
}

export async function createConversation(input: {
  userId: string;
  sessionId: string;
  title: string;
  account: Account;
}): Promise<Conversation> {
  const db = getDatabase();
  const [conversation] = await db.insert(conversations).values(input).returning();
  return conversation;
}

export async function updateConversation(
  id: string,
  userId: string,
  input: Partial<Pick<Conversation, "title" | "account">>,
): Promise<Conversation | null> {
  const db = getDatabase();
  const [conversation] = await db
    .update(conversations)
    .set({ ...input, updatedAt: new Date() })
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId)))
    .returning();
  return conversation ?? null;
}

export async function deleteConversation(id: string, userId: string): Promise<boolean> {
  const db = getDatabase();
  const deleted = await db
    .delete(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId)))
    .returning();
  return deleted.length > 0;
}

export async function appendMessage(input: {
  conversationId: string;
  role: MessageRole;
  content: string;
  signal?: AbortSignal;
}): Promise<Message> {
  const { signal, ...values } = input;
  async function save(db: Pick<ReturnType<typeof getDatabase>, "insert" | "update">) {
    signal?.throwIfAborted();
    const [message] = await db.insert(messages).values(values).returning();
    signal?.throwIfAborted();
    await db.update(conversations).set({ updatedAt: new Date() }).where(eq(conversations.id, values.conversationId));
    // Throwing here makes Drizzle roll back before it issues COMMIT.
    signal?.throwIfAborted();
    return message;
  }
  if (!signal) return save(getDatabase());
  signal.throwIfAborted();
  return getTransactionalDatabase().transaction(save);
}

export async function findConversationBySessionId(userId: string, sessionId: string): Promise<Conversation | null> {
  const db = getDatabase();
  const [conversation] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.sessionId, sessionId), eq(conversations.userId, userId)))
    .limit(1);
  return conversation ?? null;
}

export async function findConversationByIdAndSessionId(id: string, userId: string, sessionId: string): Promise<Conversation | null> {
  const db = getDatabase();
  const [conversation] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.userId, userId), eq(conversations.sessionId, sessionId)))
    .limit(1);
  return conversation ?? null;
}

export async function getConversationMessages(
  userId: string,
  conversationId: string,
  limit = MAX_HISTORY_MESSAGES,
): Promise<Message[]> {
  const retainedChars = MAX_HISTORY_MESSAGE_CHARS - HISTORY_OMISSION_MARKER.length;
  const prefixChars = Math.ceil(retainedChars / 2);
  const suffixChars = retainedChars - prefixChars;
  const db = getDatabase();
  const rows = await db
    .select({
      id: messages.id,
      conversationId: messages.conversationId,
      role: messages.role,
      content: sql<string>`case
        when length(${messages.content}) > ${MAX_HISTORY_MESSAGE_CHARS} then
          substring(${messages.content} from 1 for ${prefixChars})
          || ${HISTORY_OMISSION_MARKER}
          || substring(
            ${messages.content}
            from length(${messages.content}) - ${suffixChars - 1}
            for ${suffixChars}
          )
        else ${messages.content}
      end`,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(and(
      eq(messages.conversationId, conversationId),
      eq(conversations.userId, userId),
    ))
    .orderBy(desc(messages.createdAt))
    .limit(limit);
  return rows.reverse();
}

