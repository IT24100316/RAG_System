import { API_BASE_URL, ApiError, requestJson } from "./client.js";

export { API_BASE_URL };

export class ChatApiError extends ApiError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "ChatApiError";
  }
}

function formatChatErrorMessage(status, detail) {
  if (status === 0) {
    return "Unable to reach the backend server. Please verify the API is running and try again.";
  }
  if (status === 400 || status === 422) {
    return detail || "Your question could not be validated. Please check the text and try again.";
  }
  if (status === 401) {
    return "Your session has expired. Please sign in again.";
  }
  if (status === 403) {
    return detail || "You do not have permission to query the knowledge base.";
  }
  if (status === 503) {
    return detail || "The search or AI service is temporarily unavailable. Please try again shortly.";
  }
  if (status === 502) {
    return detail || "The AI service returned an upstream error. Please try again in a moment.";
  }
  if (status === 504) {
    return "The request timed out while waiting for the AI service. Please try again.";
  }
  if (status >= 500) {
    return "An unexpected server error occurred while answering your question.";
  }
  return detail || `Request failed with HTTP ${status}.`;
}

function validateQuestion(question) {
  const trimmedQuestion = typeof question === "string" ? question.trim() : "";
  if (!trimmedQuestion) {
    throw new ChatApiError("Please enter a question before sending.", { status: 400 });
  }
  if (trimmedQuestion.length > 2000) {
    throw new ChatApiError("Question must be 2000 characters or fewer.", { status: 400 });
  }
  return trimmedQuestion;
}

/**
 * Send a question to POST /api/chat/query and return the validated Basic RAG payload.
 */
export async function queryChat(question, { signal } = {}) {
  const trimmedQuestion = validateQuestion(question);

  let payload;
  try {
    payload = await requestJson("/api/chat/query", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ question: trimmedQuestion }),
      signal,
      formatError: formatChatErrorMessage,
    });
  } catch (err) {
    if (err instanceof ApiError) {
      throw new ChatApiError(err.message, { status: err.status, detail: err.detail });
    }
    throw err;
  }

  if (!payload || typeof payload.answer !== "string") {
    throw new ChatApiError("Received an invalid response format from the server.", {
      status: 500,
    });
  }

  return {
    question: typeof payload.question === "string" ? payload.question : trimmedQuestion,
    answer: payload.answer,
    citations: Array.isArray(payload.citations) ? payload.citations : [],
    used_fallback: Boolean(payload.used_fallback),
    retrieved_chunks_count:
      typeof payload.retrieved_chunks_count === "number" ? payload.retrieved_chunks_count : 0,
  };
}

/**
 * Send a question to POST /api/agent/query and return the validated Agentic RAG payload.
 */
export async function queryAgent(question, { signal } = {}) {
  const trimmedQuestion = validateQuestion(question);

  let payload;
  try {
    payload = await requestJson("/api/agent/query", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ question: trimmedQuestion }),
      signal,
      formatError: formatChatErrorMessage,
    });
  } catch (err) {
    if (err instanceof ApiError) {
      throw new ChatApiError(err.message, { status: err.status, detail: err.detail });
    }
    throw err;
  }

  if (!payload || typeof payload.status !== "string" || typeof payload.answer !== "string") {
    throw new ChatApiError("Received an invalid response format from the agent service.", {
      status: 500,
    });
  }

  return {
    status: payload.status,
    original_question:
      typeof payload.original_question === "string"
        ? payload.original_question
        : trimmedQuestion,
    final_query: typeof payload.final_query === "string" ? payload.final_query : null,
    answer: payload.answer,
    citations: Array.isArray(payload.citations) ? payload.citations : [],
    clarification_question:
      typeof payload.clarification_question === "string"
        ? payload.clarification_question
        : null,
    reason: typeof payload.reason === "string" ? payload.reason : null,
    used_fallback: Boolean(payload.used_fallback),
    retrieved_chunks_count:
      typeof payload.retrieved_chunks_count === "number" ? payload.retrieved_chunks_count : 0,
    attempts_used: typeof payload.attempts_used === "number" ? payload.attempts_used : 0,
  };
}
