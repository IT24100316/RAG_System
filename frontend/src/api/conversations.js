import { ApiError, requestJson } from "./client.js";

const MAX_TITLE_LENGTH = 255;
const MAX_MESSAGE_CONTENT_LENGTH = 2000;

function formatConversationErrorMessage(status, detail) {
  if (status === 0) {
    return "Unable to reach the backend server. Please verify the API is running and try again.";
  }
  if (status === 401) {
    return "Your session has expired. Please sign in again.";
  }
  if (status === 403) {
    return detail || "You do not have permission to access this conversation.";
  }
  if (status === 404) {
    return detail || "Conversation not found.";
  }
  if (status === 409) {
    return (
      detail ||
      "This conversation is currently processing another request. Please wait and try again."
    );
  }
  if (status === 400 || status === 422) {
    return (
      detail || "The request could not be validated. Please check your input and try again."
    );
  }
  if (status === 502) {
    return detail || "The AI service returned an upstream error. Please try again in a moment.";
  }
  if (status === 503) {
    return (
      detail || "The search or AI service is temporarily unavailable. Please try again shortly."
    );
  }
  if (status === 504) {
    return "The request timed out while waiting for the AI service. Please try again.";
  }
  if (status >= 500) {
    return "An unexpected server error occurred while processing the conversation.";
  }
  return detail || `Request failed with HTTP ${status}.`;
}

function validateConversationId(conversationId) {
  const cleanId = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!cleanId) {
    throw new ApiError("Conversation ID is required.", { status: 422 });
  }
  return cleanId;
}

function validateOptionalTitle(title) {
  if (title === undefined || title === null) {
    return undefined;
  }
  const cleanTitle = typeof title === "string" ? title.trim() : "";
  if (!cleanTitle) {
    throw new ApiError("Title cannot be empty or whitespace-only.", { status: 422 });
  }
  if (cleanTitle.length > MAX_TITLE_LENGTH) {
    throw new ApiError(`Title must be at most ${MAX_TITLE_LENGTH} characters.`, {
      status: 422,
    });
  }
  return cleanTitle;
}

function validateRequiredTitle(title) {
  const cleanTitle = typeof title === "string" ? title.trim() : "";
  if (!cleanTitle) {
    throw new ApiError("Title cannot be empty or whitespace-only.", { status: 422 });
  }
  if (cleanTitle.length > MAX_TITLE_LENGTH) {
    throw new ApiError(`Title must be at most ${MAX_TITLE_LENGTH} characters.`, {
      status: 422,
    });
  }
  return cleanTitle;
}

function validateMessageContent(content) {
  const cleanContent = typeof content === "string" ? content.trim() : "";
  if (!cleanContent) {
    throw new ApiError("Please enter a message before sending.", { status: 422 });
  }
  if (cleanContent.length > MAX_MESSAGE_CONTENT_LENGTH) {
    throw new ApiError(
      `Message content must be at most ${MAX_MESSAGE_CONTENT_LENGTH} characters.`,
      { status: 422 }
    );
  }
  return cleanContent;
}

/**
 * List conversations owned by the authenticated user.
 */
export async function listConversations({ limit = 20, offset = 0, signal } = {}) {
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  });

  const payload = await requestJson(`/api/conversations?${params.toString()}`, {
    method: "GET",
    signal,
    formatError: formatConversationErrorMessage,
  });

  if (!payload || !Array.isArray(payload.conversations)) {
    throw new ApiError("Received an invalid conversation list response from the server.", {
      status: 500,
    });
  }

  return {
    conversations: payload.conversations,
    total: typeof payload.total === "number" ? payload.total : payload.conversations.length,
    limit: typeof payload.limit === "number" ? payload.limit : limit,
    offset: typeof payload.offset === "number" ? payload.offset : offset,
  };
}

/**
 * Create a new persistent conversation.
 */
export async function createConversation({ title, signal } = {}) {
  const cleanTitle = validateOptionalTitle(title);
  const body = cleanTitle !== undefined ? { title: cleanTitle } : {};

  const payload = await requestJson("/api/conversations", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
    formatError: formatConversationErrorMessage,
  });

  if (!payload || !payload.conversation || typeof payload.conversation.id !== "string") {
    throw new ApiError("Received an invalid create conversation response from the server.", {
      status: 500,
    });
  }

  return payload;
}

/**
 * Fetch a single conversation and its ordered messages.
 */
export async function getConversation(conversationId, { signal } = {}) {
  const cleanId = validateConversationId(conversationId);

  const payload = await requestJson(`/api/conversations/${encodeURIComponent(cleanId)}`, {
    method: "GET",
    signal,
    formatError: formatConversationErrorMessage,
  });

  if (
    !payload ||
    !payload.conversation ||
    typeof payload.conversation.id !== "string" ||
    !Array.isArray(payload.messages)
  ) {
    throw new ApiError("Received an invalid conversation detail response from the server.", {
      status: 500,
    });
  }

  return payload;
}

/**
 * Update a conversation's title.
 */
export async function updateConversationTitle(conversationId, title, { signal } = {}) {
  const cleanId = validateConversationId(conversationId);
  const cleanTitle = validateRequiredTitle(title);

  const payload = await requestJson(`/api/conversations/${encodeURIComponent(cleanId)}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ title: cleanTitle }),
    signal,
    formatError: formatConversationErrorMessage,
  });

  if (!payload || !payload.conversation || typeof payload.conversation.id !== "string") {
    throw new ApiError("Received an invalid update conversation response from the server.", {
      status: 500,
    });
  }

  return payload;
}

/**
 * Delete a conversation owned by the authenticated user.
 */
export async function deleteConversation(conversationId, { signal } = {}) {
  const cleanId = validateConversationId(conversationId);

  const payload = await requestJson(`/api/conversations/${encodeURIComponent(cleanId)}`, {
    method: "DELETE",
    signal,
    formatError: formatConversationErrorMessage,
  });

  if (!payload || payload.deleted !== true || typeof payload.conversation_id !== "string") {
    throw new ApiError("Received an invalid delete conversation response from the server.", {
      status: 500,
    });
  }

  return payload;
}

/**
 * Send a user message within a conversation using Agentic RAG.
 */
export async function sendConversationMessage(conversationId, content, { signal } = {}) {
  const cleanId = validateConversationId(conversationId);
  const cleanContent = validateMessageContent(content);

  const payload = await requestJson(
    `/api/conversations/${encodeURIComponent(cleanId)}/messages`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ content: cleanContent }),
      signal,
      formatError: formatConversationErrorMessage,
    }
  );

  if (
    !payload ||
    !payload.user_message ||
    !payload.assistant_message ||
    !payload.agent_response
  ) {
    throw new ApiError("Received an invalid send message response from the server.", {
      status: 500,
    });
  }

  return payload;
}
