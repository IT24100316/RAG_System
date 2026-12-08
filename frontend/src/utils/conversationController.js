import { ApiError } from "../api/client.js";
import {
  normalizeConversationMessages,
  normalizeSendMessageResponse,
} from "./chatHelpers.js";

/**
 * Sort conversations by updated_at descending (newest activity first).
 */
export function sortConversationsByUpdatedDesc(conversations) {
  if (!Array.isArray(conversations)) {
    return [];
  }
  return [...conversations].sort((a, b) => {
    const tA = a?.updated_at ? Date.parse(a.updated_at) : 0;
    const tB = b?.updated_at ? Date.parse(b.updated_at) : 0;
    return (Number.isFinite(tB) ? tB : 0) - (Number.isFinite(tA) ? tA : 0);
  });
}

export function upsertConversationInList(conversations, conversation) {
  if (!conversation || !conversation.id) {
    return sortConversationsByUpdatedDesc(conversations);
  }
  const filtered = (Array.isArray(conversations) ? conversations : []).filter(
    (c) => c && c.id !== conversation.id
  );
  return sortConversationsByUpdatedDesc([conversation, ...filtered]);
}

export function removeConversationFromList(conversations, conversationId) {
  if (!Array.isArray(conversations)) {
    return [];
  }
  return conversations.filter((c) => c && c.id !== conversationId);
}

export function deriveInitialConversationTitle(content) {
  const trimmed = typeof content === "string" ? content.trim() : "";
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.length <= 60) {
    return trimmed;
  }
  return `${trimmed.slice(0, 57).trimEnd()}...`;
}

export function formatConversationTimestamp(isoValue) {
  if (typeof isoValue !== "string" || !isoValue.trim()) {
    return "";
  }
  const parsed = new Date(isoValue);
  if (Number.isNaN(parsed.getTime())) {
    return "";
  }
  return parsed.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function getConversationInitial(title) {
  if (typeof title !== "string") {
    return "C";
  }
  const match = title.trim().match(/[A-Za-z0-9]/);
  return match ? match[0].toUpperCase() : "C";
}

export function groupConversationsByDate(conversations, now = new Date()) {
  const sorted = sortConversationsByUpdatedDesc(conversations);
  if (sorted.length === 0) {
    return [];
  }

  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 24 * 60 * 60 * 1000;

  const groups = {
    Today: [],
    Yesterday: [],
    Earlier: [],
  };

  for (const conv of sorted) {
    const rawDate = conv?.updated_at || conv?.created_at;
    const parsed = typeof rawDate === "string" ? new Date(rawDate) : null;
    if (!parsed || Number.isNaN(parsed.getTime())) {
      groups.Earlier.push(conv);
      continue;
    }
    const dayStart = new Date(
      parsed.getFullYear(),
      parsed.getMonth(),
      parsed.getDate()
    ).getTime();

    if (dayStart >= todayStart) {
      groups.Today.push(conv);
    } else if (dayStart >= yesterdayStart) {
      groups.Yesterday.push(conv);
    } else {
      groups.Earlier.push(conv);
    }
  }

  return ["Today", "Yesterday", "Earlier"]
    .filter((label) => groups[label].length > 0)
    .map((label) => ({ label, items: groups[label] }));
}

export function getUserMessageStatusMeta(message) {
  const turnStatus = message?.turn_status;
  if (turnStatus === "processing") {
    return {
      label: "Processing...",
      isProcessing: true,
      isFailed: false,
      badgeClass: "border-indigo-200 bg-indigo-50 text-indigo-700",
    };
  }
  if (turnStatus === "failed") {
    return {
      label: "Failed",
      isProcessing: false,
      isFailed: true,
      badgeClass: "border-rose-200 bg-rose-50 text-rose-700",
    };
  }
  return {
    label: null,
    isProcessing: false,
    isFailed: false,
    badgeClass: "",
  };
}

export function classifyConversationError(err) {
  const status = err instanceof ApiError ? err.status : 0;
  const message =
    err instanceof Error && err.message
      ? err.message
      : "An unexpected conversation error occurred.";

  return {
    status,
    message,
    isUnauthorized: status === 401,
    isNotFound: status === 404,
    isConflict: status === 409,
    isValidation: status === 422 || status === 400,
    isServiceFailure: status === 502 || status === 503 || status === 504,
  };
}

/**
 * Pure controller for selecting and loading a conversation with race protection.
 */
export async function executeSelectConversation({
  conversationId,
  isCurrentRequest,
  getConversationFn,
  signal,
  onStart,
  onSuccess,
  onNotFound,
  onError,
  onComplete,
}) {
  onStart?.();
  try {
    const detail = await getConversationFn(conversationId, { signal });
    if (!isCurrentRequest()) {
      return null;
    }
    const normalizedMessages = normalizeConversationMessages(detail.messages);
    onSuccess?.(detail.conversation, normalizedMessages);
    return { conversation: detail.conversation, messages: normalizedMessages };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return null;
    }
    if (!isCurrentRequest()) {
      return null;
    }
    const classified = classifyConversationError(err);
    if (classified.isNotFound) {
      onNotFound?.(classified);
    } else {
      onError?.(classified);
    }
    return null;
  } finally {
    if (isCurrentRequest()) {
      onComplete?.();
    }
  }
}

/**
 * Pure controller for deleting a conversation and clearing active state if deleted.
 */
export async function executeDeleteConversation({
  conversationId,
  activeConversationId,
  deleteConversationFn,
  listConversationsFn,
  onDeleted,
  onError,
}) {
  try {
    await deleteConversationFn(conversationId);
    const wasActive = activeConversationId === conversationId;
    let refreshedList = null;
    if (listConversationsFn) {
      try {
        const listRes = await listConversationsFn();
        refreshedList = sortConversationsByUpdatedDesc(listRes.conversations);
      } catch {
        // Fallback to local removal if background refresh fails
      }
    }
    onDeleted?.({ conversationId, wasActive, refreshedList });
    return { deleted: true, wasActive };
  } catch (err) {
    const classified = classifyConversationError(err);
    onError?.(classified);
    return { deleted: false, error: classified };
  }
}

/**
 * Pure controller for sending a message within a persistent Agentic RAG conversation.
 */
export async function executeSendMessage({
  content,
  activeConversationId,
  createConversationFn,
  sendConversationMessageFn,
  getConversationFn,
  listConversationsFn,
  signal,
  onConversationCreated,
  onOptimisticUserMessage,
  onSuccess,
  onConflict,
  onNotFound,
  onFailure,
  onComplete,
}) {
  const trimmed = typeof content === "string" ? content.trim() : "";
  if (!trimmed) {
    return null;
  }

  let targetConversationId = activeConversationId;
  try {
    if (!targetConversationId) {
      const created = await createConversationFn({
        title: deriveInitialConversationTitle(trimmed),
        signal,
      });
      targetConversationId = created.conversation.id;
      onConversationCreated?.(created.conversation);
    }

    const optimisticUserMsg = {
      id: `optimistic-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      conversation_id: targetConversationId,
      role: "user",
      content: trimmed,
      text: trimmed,
      citations: [],
      status: null,
      sequence_number: Number.MAX_SAFE_INTEGER,
      turn_status: "processing",
      isOptimistic: true,
    };
    onOptimisticUserMessage?.(optimisticUserMsg, targetConversationId);

    const response = await sendConversationMessageFn(targetConversationId, trimmed, {
      signal,
    });
    const { userMessage, assistantMessage } = normalizeSendMessageResponse(response);

    let refreshedConversations = null;
    if (listConversationsFn) {
      try {
        const listRes = await listConversationsFn();
        refreshedConversations = sortConversationsByUpdatedDesc(listRes.conversations);
      } catch {
        // Keep current list updated if refresh fails
      }
    }

    onSuccess?.({
      conversationId: targetConversationId,
      optimisticId: optimisticUserMsg.id,
      userMessage,
      assistantMessage,
      refreshedConversations,
    });

    return { conversationId: targetConversationId, userMessage, assistantMessage };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return null;
    }

    const classified = classifyConversationError(err);

    if (classified.isNotFound) {
      let refreshedConversations = null;
      if (listConversationsFn) {
        try {
          const listRes = await listConversationsFn();
          refreshedConversations = sortConversationsByUpdatedDesc(listRes.conversations);
        } catch {
          // ignore
        }
      }
      onNotFound?.(classified, refreshedConversations);
      return null;
    }

    let reloadedMessages = null;
    if (targetConversationId && getConversationFn && !classified.isValidation) {
      try {
        const detail = await getConversationFn(targetConversationId);
        reloadedMessages = normalizeConversationMessages(detail.messages);
      } catch {
        // Keep existing UI state if reload fails
      }
    }

    if (classified.isConflict) {
      onConflict?.(classified, reloadedMessages, targetConversationId);
    } else {
      onFailure?.(classified, reloadedMessages, targetConversationId, trimmed);
    }
    return null;
  } finally {
    onComplete?.();
  }
}
