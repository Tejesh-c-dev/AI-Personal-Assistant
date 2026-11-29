import { DatabaseUnavailableError } from "./db";

import { NextResponse } from "next/server";
import { logEvent, sanitizeErrorCategory } from "./observability";

export function databaseErrorResponse(error: unknown, requestId?: string) {
  if (error instanceof DatabaseUnavailableError) {
    logEvent("error", "database.request.failed", {
      requestId,
      errorCategory: "database",
      statusCode: 503,
    });
    return NextResponse.json({ error: error.message, code: "DATABASE_UNAVAILABLE" }, { status: 503 });
  }

  logEvent("error", "database.request.failed", {
    requestId,
    errorCategory: "database",
    statusCode: 500,
  });
  return NextResponse.json({ error: "Conversation history could not be loaded." }, { status: 500 });
}

export function logRequestFailure(requestId: string, category: string): void {
  logEvent("error", "chat.stage.failed", {
    requestId,
    operation: "chat",
    errorCategory: sanitizeErrorCategory(category),
  });
}

export function invalidRequestResponse(message = "Invalid request.") {
  return NextResponse.json({ error: message }, { status: 400 });
}

export function notFoundResponse() {
  return NextResponse.json({ error: "Conversation not found." }, { status: 404 });
}

export function unauthorizedResponse() {
  return NextResponse.json({ error: "Authentication is required." }, { status: 401 });
}
