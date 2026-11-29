import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  from: vi.fn(),
  innerJoin: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
}));

vi.mock("./db", () => ({
  getDatabase: () => ({ select: mocks.select }),
}));

import { getConversationMessages } from "./conversations";
import { conversations, messages } from "./db/schema";
import {
  HISTORY_OMISSION_MARKER,
  MAX_HISTORY_MESSAGE_CHARS,
} from "./adk/history-limits";

const query = {
  from: mocks.from,
  innerJoin: mocks.innerJoin,
  where: mocks.where,
  orderBy: mocks.orderBy,
  limit: mocks.limit,
};

const rows = [
  {
    id: "message-old",
    conversationId: "conversation-a",
    role: "user",
    content: "Earlier message",
    createdAt: new Date("2026-11-01T10:00:00Z"),
  },
  {
    id: "message-new",
    conversationId: "conversation-a",
    role: "assistant",
    content: "Recent response",
    createdAt: new Date("2026-11-01T10:01:00Z"),
  },
];

describe("conversation context retrieval", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.select.mockReturnValue(query);
    mocks.from.mockReturnValue(query);
    mocks.innerJoin.mockReturnValue(query);
    mocks.where.mockReturnValue(query);
    mocks.orderBy.mockReturnValue(query);
    mocks.limit.mockResolvedValue([...rows].reverse());
  });

  it("retrieves only the selected user's conversation and returns messages chronologically", async () => {
    await expect(getConversationMessages("user-a", "conversation-a", 20)).resolves.toEqual(rows);

    expect(mocks.from).toHaveBeenCalledWith(messages);
    expect(mocks.innerJoin).toHaveBeenCalledWith(
      conversations,
      eq(messages.conversationId, conversations.id),
    );
    expect(mocks.where).toHaveBeenCalledWith(and(
      eq(messages.conversationId, "conversation-a"),
      eq(conversations.userId, "user-a"),
    ));
    expect(mocks.limit).toHaveBeenCalledWith(20);

    const projection = mocks.select.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(projection)).toEqual([
      "id",
      "conversationId",
      "role",
      "content",
      "createdAt",
    ]);

    const contentQuery = new PgDialect().sqlToQuery(projection.content as SQL);
    expect(contentQuery.sql).toContain("substring");
    expect(contentQuery.params).toContain(MAX_HISTORY_MESSAGE_CHARS);
    expect(contentQuery.params).toContain(HISTORY_OMISSION_MARKER);
  });
});
