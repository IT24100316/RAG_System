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
      badgeClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
      cardClassSelected: "border-indigo-500/50 bg-slate-950/80",
      cardClassDefault: "border-slate-800 bg-slate-950/60 hover:border-slate-700",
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
            badgeClass: "border-amber-500/40 bg-amber-500/15 text-amber-200",
            cardClassSelected: "border-amber-500/50 bg-amber-500/10",
            cardClassDefault: "border-amber-500/30 bg-amber-500/5 hover:border-amber-500/50",
            hint: message.reason || "The agent used a fallback response.",
          };
        }
        return {
          label: "Agentic Answer",
          isWarning: false,
          isError: false,
          badgeClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
          cardClassSelected: "border-indigo-500/50 bg-slate-950/80",
          cardClassDefault: "border-slate-800 bg-slate-950/60 hover:border-slate-700",
          hint: null,
        };
      case "clarification_needed":
        return {
          label: "Clarification Needed",
          isWarning: true,
          isError: false,
          badgeClass: "border-sky-500/40 bg-sky-500/15 text-sky-200",
          cardClassSelected: "border-sky-500/50 bg-sky-500/10",
          cardClassDefault: "border-sky-500/30 bg-sky-500/5 hover:border-sky-500/50",
          hint: message.reason || "Please clarify your question so the agent can search more accurately.",
        };
      case "invalid_query":
        return {
          label: "Invalid Query",
          isWarning: true,
          isError: false,
          badgeClass: "border-amber-500/40 bg-amber-500/15 text-amber-200",
          cardClassSelected: "border-amber-500/50 bg-amber-500/10",
          cardClassDefault: "border-amber-500/30 bg-amber-500/5 hover:border-amber-500/50",
          hint: message.reason || "Please rephrase your question.",
        };
      case "abstained":
        return {
          label: "Abstained",
          isWarning: true,
          isError: false,
          badgeClass: "border-amber-500/40 bg-amber-500/15 text-amber-200",
          cardClassSelected: "border-amber-500/50 bg-amber-500/10",
          cardClassDefault: "border-amber-500/30 bg-amber-500/5 hover:border-amber-500/50",
          hint:
            message.reason ||
            "The agent abstained because indexed documents did not provide enough evidence.",
        };
      case "error":
      default:
        return {
          label: "Agent Error",
          isWarning: true,
          isError: true,
          badgeClass: "border-rose-500/40 bg-rose-500/15 text-rose-200",
          cardClassSelected: "border-rose-500/50 bg-rose-500/10",
          cardClassDefault: "border-rose-500/30 bg-rose-500/5 hover:border-rose-500/50",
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
      badgeClass: "border-amber-500/40 bg-amber-500/15 text-amber-200",
      cardClassSelected: "border-amber-500/50 bg-amber-500/10",
      cardClassDefault: "border-amber-500/30 bg-amber-500/5 hover:border-amber-500/50",
      hint: fallbackInfo.hint,
    };
  }

  return {
    label: "Grounded Answer",
    isWarning: false,
    isError: false,
    badgeClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
    cardClassSelected: "border-indigo-500/50 bg-slate-950/80",
    cardClassDefault: "border-slate-800 bg-slate-950/60 hover:border-slate-700",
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
