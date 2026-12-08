export const RAG_MODES = {
  BASIC: "basic",
  AGENT: "agent",
};

export const DEFAULT_RAG_MODE = RAG_MODES.BASIC;

export function classifyBasicFallback(message) {
  if (!message || !message.used_fallback) {
    return null;
  }
  const lower = (message.answer || "").toLowerCase();
  if (
    message.retrieved_chunks_count === 0 &&
    (lower.includes("no indexed documents") || lower.includes("knowledge base"))
  ) {
    return {
      kind: "empty_kb",
      label: "Empty Knowledge Base",
      hint: "No indexed PDFs are currently available. Upload and index documents in the Admin Dashboard first.",
    };
  }
  return {
    kind: "no_relevant_chunks",
    label: "Insufficient Context",
    hint: "The uploaded documents did not contain enough evidence to answer this question.",
  };
}

export function getAssistantStatusMeta(message) {
  if (!message) {
    return {
      label: "Grounded Answer",
      isWarning: false,
      isError: false,
      badgeClass: "border-[#E7EBF5] bg-[#F8FAFF] text-[#26324A]",
      cardClassSelected: "border-[#C7D0F6] bg-white ring-1 ring-[#C7D0F6]/70 shadow-[0_4px_14px_rgba(115,127,232,0.12)]",
      cardClassDefault: "border-white bg-white shadow-[0_2px_8px_rgba(38,50,74,0.06)] hover:border-[#D4DCF5]",
      hint: null,
    };
  }

  if (message.mode === RAG_MODES.AGENT) {
    switch (message.status) {
      case "answered":
        if (message.used_fallback) {
          return {
            label: "Agentic Fallback",
            isWarning: true,
            isError: false,
            badgeClass: "border-amber-200/80 bg-amber-50/70 text-amber-800",
            cardClassSelected: "border-amber-300 bg-white ring-1 ring-amber-200/70 shadow-[0_4px_14px_rgba(38,50,74,0.07)]",
            cardClassDefault: "border-amber-100 bg-white shadow-[0_2px_8px_rgba(38,50,74,0.06)] hover:border-amber-200",
            hint: message.reason || "The agent used a fallback response.",
          };
        }
        return {
          label: "Agentic Answer",
          isWarning: false,
          isError: false,
          badgeClass: "border-[#E7EBF5] bg-[#F8FAFF] text-[#5663D1]",
          cardClassSelected: "border-[#C7D0F6] bg-white ring-1 ring-[#C7D0F6]/70 shadow-[0_4px_14px_rgba(115,127,232,0.12)]",
          cardClassDefault: "border-white bg-white shadow-[0_2px_8px_rgba(38,50,74,0.06)] hover:border-[#D4DCF5]",
          hint: null,
        };
      case "clarification_needed":
        return {
          label: "Clarification Needed",
          isWarning: true,
          isError: false,
          badgeClass: "border-sky-200/80 bg-sky-50/70 text-sky-800",
          cardClassSelected: "border-sky-300 bg-white ring-1 ring-sky-200/70 shadow-[0_4px_14px_rgba(38,50,74,0.07)]",
          cardClassDefault: "border-sky-100 bg-white shadow-[0_2px_8px_rgba(38,50,74,0.06)] hover:border-sky-200",
          hint: message.reason || "Please clarify your question so the agent can search more accurately.",
        };
      case "invalid_query":
        return {
          label: "Invalid Query",
          isWarning: true,
          isError: false,
          badgeClass: "border-amber-200/80 bg-amber-50/70 text-amber-800",
          cardClassSelected: "border-amber-300 bg-white ring-1 ring-amber-200/70 shadow-[0_4px_14px_rgba(38,50,74,0.07)]",
          cardClassDefault: "border-amber-100 bg-white shadow-[0_2px_8px_rgba(38,50,74,0.06)] hover:border-amber-200",
          hint: message.reason || "Please rephrase your question.",
        };
      case "abstained":
        return {
          label: "Abstained",
          isWarning: true,
          isError: false,
          badgeClass: "border-amber-200/80 bg-amber-50/70 text-amber-800",
          cardClassSelected: "border-amber-300 bg-white ring-1 ring-amber-200/70 shadow-[0_4px_14px_rgba(38,50,74,0.07)]",
          cardClassDefault: "border-amber-100 bg-white shadow-[0_2px_8px_rgba(38,50,74,0.06)] hover:border-amber-200",
          hint:
            message.reason ||
            "The agent abstained because indexed documents did not provide enough evidence.",
        };
      case null:
      case undefined:
        return {
          label: "Agentic Answer",
          isWarning: false,
          isError: false,
          badgeClass: "border-[#E7EBF5] bg-[#F8FAFF] text-[#5663D1]",
          cardClassSelected: "border-[#C7D0F6] bg-white ring-1 ring-[#C7D0F6]/70 shadow-[0_4px_14px_rgba(115,127,232,0.12)]",
          cardClassDefault: "border-white bg-white shadow-[0_2px_8px_rgba(38,50,74,0.06)] hover:border-[#D4DCF5]",
          hint: null,
        };
      case "error":
      default:
        return {
          label: "Agent Error",
          isWarning: true,
          isError: true,
          badgeClass: "border-rose-200/80 bg-rose-50/70 text-rose-800",
          cardClassSelected: "border-rose-300 bg-white ring-1 ring-rose-200/70 shadow-[0_4px_14px_rgba(38,50,74,0.07)]",
          cardClassDefault: "border-rose-100 bg-white shadow-[0_2px_8px_rgba(38,50,74,0.06)] hover:border-rose-200",
          hint: message.reason || "The agent encountered an error while processing your question.",
        };
    }
  }

  const fallbackInfo = classifyBasicFallback(message);
  if (fallbackInfo) {
    return {
      label: fallbackInfo.label,
      isWarning: true,
      isError: false,
      badgeClass: "border-amber-200/80 bg-amber-50/70 text-amber-800",
      cardClassSelected: "border-amber-300 bg-white ring-1 ring-amber-200/70 shadow-[0_4px_14px_rgba(38,50,74,0.07)]",
      cardClassDefault: "border-amber-100 bg-white shadow-[0_2px_8px_rgba(38,50,74,0.06)] hover:border-amber-200",
      hint: fallbackInfo.hint,
    };
  }

  return {
    label: "Grounded Answer",
    isWarning: false,
    isError: false,
    badgeClass: "border-[#E7EBF5] bg-[#F8FAFF] text-[#26324A]",
    cardClassSelected: "border-[#C7D0F6] bg-white ring-1 ring-[#C7D0F6]/70 shadow-[0_4px_14px_rgba(115,127,232,0.12)]",
    cardClassDefault: "border-white bg-white shadow-[0_2px_8px_rgba(38,50,74,0.06)] hover:border-[#D4DCF5]",
    hint: null,
  };
}

export function getDisplayAnswerText(message) {
  if (!message) {
    return "";
  }
  const answer = typeof message.answer === "string" ? message.answer.trim() : "";
  const clarification =
    typeof message.clarification_question === "string"
      ? message.clarification_question.trim()
      : "";

  if (message.mode === RAG_MODES.AGENT && message.status === "clarification_needed") {
    if (clarification && !answer) {
      return clarification;
    }
  }
  return answer || clarification || "";
}

export function getMessageCitations(message) {
  return Array.isArray(message?.citations) ? message.citations : [];
}

export async function submitChatQuery({
  question,
  mode = DEFAULT_RAG_MODE,
  queryBasicFn,
  queryAgentFn,
  signal,
  idFactory = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
}) {
  if (mode === RAG_MODES.AGENT) {
    const data = await queryAgentFn(question, { signal });
    return {
      id: `assistant-${idFactory()}`,
      role: "assistant",
      mode: RAG_MODES.AGENT,
      status: data.status,
      question: data.original_question,
      final_query: data.final_query ?? null,
      answer: data.answer,
      citations: Array.isArray(data.citations) ? data.citations : [],
      clarification_question: data.clarification_question ?? null,
      reason: data.reason ?? null,
      used_fallback: Boolean(data.used_fallback),
      retrieved_chunks_count:
        typeof data.retrieved_chunks_count === "number" ? data.retrieved_chunks_count : 0,
      attempts_used: typeof data.attempts_used === "number" ? data.attempts_used : 0,
    };
  }

  const data = await queryBasicFn(question, { signal });
  return {
    id: `assistant-${idFactory()}`,
    role: "assistant",
    mode: RAG_MODES.BASIC,
    status: data.used_fallback ? "fallback" : "answered",
    question: data.question,
    final_query: null,
    answer: data.answer,
    citations: Array.isArray(data.citations) ? data.citations : [],
    clarification_question: null,
    reason: null,
    used_fallback: Boolean(data.used_fallback),
    retrieved_chunks_count:
      typeof data.retrieved_chunks_count === "number" ? data.retrieved_chunks_count : 0,
    attempts_used: 0,
  };
}

/**
 * Normalize a persisted MessageDto from GET /api/conversations/:conversationId
 * without inventing missing AgentQueryResponse metadata.
 */
export function normalizePersistedMessage(messageDto) {
  if (!messageDto || typeof messageDto !== "object") {
    return null;
  }

  const role = messageDto.role === "user" ? "user" : "assistant";
  const content = typeof messageDto.content === "string" ? messageDto.content : "";
  const citations = Array.isArray(messageDto.citations) ? messageDto.citations : [];

  return {
    id: messageDto.id,
    conversation_id: messageDto.conversation_id ?? null,
    role,
    mode: RAG_MODES.AGENT,
    content,
    text: content,
    answer: role === "assistant" ? content : undefined,
    citations,
    status: messageDto.status ?? null,
    sequence_number:
      typeof messageDto.sequence_number === "number" ? messageDto.sequence_number : 0,
    turn_status: messageDto.turn_status ?? "completed",
    reply_to_message_id: messageDto.reply_to_message_id ?? null,
    created_at: messageDto.created_at ?? null,
    final_query: null,
    clarification_question: null,
    reason: null,
    used_fallback: undefined,
    retrieved_chunks_count: undefined,
    attempts_used: undefined,
  };
}

/**
 * Normalize and deterministically order persisted messages by sequence_number ASC.
 */
export function normalizeConversationMessages(messages) {
  if (!Array.isArray(messages)) {
    return [];
  }

  return messages
    .map(normalizePersistedMessage)
    .filter(Boolean)
    .sort((a, b) => a.sequence_number - b.sequence_number);
}

/**
 * Normalize POST /api/conversations/:conversationId/messages response,
 * attaching live agent_response metadata to the assistant message.
 */
export function normalizeSendMessageResponse(sendResponse) {
  if (!sendResponse || typeof sendResponse !== "object") {
    throw new Error("Invalid send message response.");
  }

  const userMessage = normalizePersistedMessage(sendResponse.user_message);
  const baseAssistant = normalizePersistedMessage(sendResponse.assistant_message);
  const agent = sendResponse.agent_response;

  if (!userMessage || !baseAssistant) {
    throw new Error("Send message response is missing persisted messages.");
  }

  const agentCitations = Array.isArray(agent?.citations) ? agent.citations : [];
  const mergedCitations =
    baseAssistant.citations.length > 0 ? baseAssistant.citations : agentCitations;

  const assistantMessage = {
    ...baseAssistant,
    citations: mergedCitations,
    status: baseAssistant.status ?? agent?.status ?? null,
    question:
      typeof agent?.original_question === "string"
        ? agent.original_question
        : userMessage.content,
    final_query: typeof agent?.final_query === "string" ? agent.final_query : null,
    clarification_question:
      typeof agent?.clarification_question === "string"
        ? agent.clarification_question
        : null,
    reason: typeof agent?.reason === "string" ? agent.reason : null,
    used_fallback:
      typeof agent?.used_fallback === "boolean" ? agent.used_fallback : undefined,
    retrieved_chunks_count:
      typeof agent?.retrieved_chunks_count === "number"
        ? agent.retrieved_chunks_count
        : undefined,
    attempts_used:
      typeof agent?.attempts_used === "number" ? agent.attempts_used : undefined,
  };

  return {
    userMessage,
    assistantMessage,
  };
}
