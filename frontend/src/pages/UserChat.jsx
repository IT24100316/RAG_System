import { useCallback, useEffect, useRef, useState } from "react";
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  sendConversationMessage,
} from "../api/conversations.js";
import ConversationSidebar from "../components/ConversationSidebar.jsx";
import {
  getAssistantStatusMeta,
  getDisplayAnswerText,
  getMessageCitations,
} from "../utils/chatHelpers.js";
import {
  classifyConversationError,
  executeDeleteConversation,
  executeSelectConversation,
  executeSendMessage,
  getUserMessageStatusMeta,
  removeConversationFromList,
  sortConversationsByUpdatedDesc,
  upsertConversationInList,
} from "../utils/conversationController.js";

const SNIPPET_COLLAPSE_THRESHOLD = 180;

export default function UserChat() {
  const [conversations, setConversations] = useState([]);
  const [activeConversationId, setActiveConversationId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [selectedAssistantId, setSelectedAssistantId] = useState(null);
  const [questionInput, setQuestionInput] = useState("");
  const [isLoadingConversations, setIsLoadingConversations] = useState(true);
  const [conversationsError, setConversationsError] = useState(null);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState(null);
  const [conflictError, setConflictError] = useState(null);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isMobileSourcesOpen, setIsMobileSourcesOpen] = useState(false);
  const [expandedCitations, setExpandedCitations] = useState({});

  const inFlightRef = useRef(false);
  const historyEpochRef = useRef(0);
  const listAbortRef = useRef(null);
  const historyAbortRef = useRef(null);
  const sendAbortRef = useRef(null);
  const isMountedRef = useRef(true);
  const messagesEndRef = useRef(null);

  const trimmedInput = questionInput.trim();
  const isSubmitDisabled = isSending || isLoadingHistory || trimmedInput.length === 0;

  const loadConversations = useCallback(async () => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;

    setIsLoadingConversations(true);
    setConversationsError(null);

    try {
      const data = await listConversations({ signal: controller.signal });
      if (!isMountedRef.current || listAbortRef.current !== controller) {
        return;
      }
      setConversations(sortConversationsByUpdatedDesc(data.conversations));
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return;
      }
      if (!isMountedRef.current || listAbortRef.current !== controller) {
        return;
      }
      const classified = classifyConversationError(err);
      setConversationsError(classified.message);
    } finally {
      if (listAbortRef.current === controller) {
        listAbortRef.current = null;
      }
      if (isMountedRef.current) {
        setIsLoadingConversations(false);
      }
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    loadConversations();
    return () => {
      isMountedRef.current = false;
      listAbortRef.current?.abort();
      historyAbortRef.current?.abort();
      sendAbortRef.current?.abort();
      inFlightRef.current = false;
    };
  }, [loadConversations]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, isSending, isLoadingHistory]);

  const activeConversation =
    conversations.find((c) => c.id === activeConversationId) || null;

  const selectedMessage =
    messages.find((m) => m.id === selectedAssistantId && m.role === "assistant") ||
    [...messages].reverse().find((m) => m.role === "assistant") ||
    null;

  function handleNewConversation() {
    if (inFlightRef.current || isSending) {
      return;
    }
    historyAbortRef.current?.abort();
    historyEpochRef.current += 1;
    setActiveConversationId(null);
    setMessages([]);
    setSelectedAssistantId(null);
    setExpandedCitations({});
    setIsLoadingHistory(false);
    setError(null);
    setConflictError(null);
  }

  async function handleSelectConversation(conversationId) {
    if (inFlightRef.current || isSending || !conversationId) {
      return;
    }

    historyAbortRef.current?.abort();
    const controller = new AbortController();
    historyAbortRef.current = controller;
    historyEpochRef.current += 1;
    const requestEpoch = historyEpochRef.current;

    setActiveConversationId(conversationId);
    setSelectedAssistantId(null);
    setExpandedCitations({});
    setError(null);
    setConflictError(null);

    await executeSelectConversation({
      conversationId,
      signal: controller.signal,
      getConversationFn: getConversation,
      isCurrentRequest: () =>
        isMountedRef.current && historyEpochRef.current === requestEpoch,
      onStart: () => {
        setIsLoadingHistory(true);
      },
      onSuccess: (conv, normalizedMessages) => {
        setConversations((prev) => upsertConversationInList(prev, conv));
        setMessages(normalizedMessages);
        const lastAssistant = [...normalizedMessages]
          .reverse()
          .find((m) => m.role === "assistant");
        setSelectedAssistantId(lastAssistant?.id ?? null);
      },
      onNotFound: (classified) => {
        setError(classified.message);
        setActiveConversationId(null);
        setMessages([]);
        setConversations((prev) => removeConversationFromList(prev, conversationId));
        loadConversations();
      },
      onError: (classified) => {
        setError(classified.message);
      },
      onComplete: () => {
        if (historyAbortRef.current === controller) {
          historyAbortRef.current = null;
        }
        setIsLoadingHistory(false);
      },
    });
  }

  async function handleDeleteConversation(conversationId) {
    if (inFlightRef.current || isSending) {
      return { deleted: false };
    }

    return executeDeleteConversation({
      conversationId,
      activeConversationId,
      deleteConversationFn: deleteConversation,
      listConversationsFn: listConversations,
      onDeleted: ({ wasActive, refreshedList }) => {
        if (!isMountedRef.current) {
          return;
        }
        if (refreshedList) {
          setConversations(refreshedList);
        } else {
          setConversations((prev) => removeConversationFromList(prev, conversationId));
        }
        if (wasActive) {
          setActiveConversationId(null);
          setMessages([]);
          setSelectedAssistantId(null);
          setExpandedCitations({});
          setError(null);
          setConflictError(null);
        }
      },
    });
  }

  async function handleSubmit(event) {
    event.preventDefault();

    if (inFlightRef.current || isSending || isLoadingHistory) {
      return;
    }

    const trimmed = questionInput.trim();
    if (!trimmed) {
      return;
    }

    const controller = new AbortController();
    sendAbortRef.current = controller;
    inFlightRef.current = true;
    setIsSending(true);
    setError(null);
    setConflictError(null);
    setQuestionInput("");

    await executeSendMessage({
      content: trimmed,
      activeConversationId,
      createConversationFn: createConversation,
      sendConversationMessageFn: sendConversationMessage,
      getConversationFn: getConversation,
      listConversationsFn: listConversations,
      signal: controller.signal,
      onConversationCreated: (conv) => {
        if (!isMountedRef.current) {
          return;
        }
        setActiveConversationId(conv.id);
        setConversations((prev) => upsertConversationInList(prev, conv));
      },
      onOptimisticUserMessage: (optimisticMsg) => {
        if (!isMountedRef.current) {
          return;
        }
        setMessages((prev) => [...prev, optimisticMsg]);
      },
      onSuccess: ({
        optimisticId,
        userMessage,
        assistantMessage,
        refreshedConversations,
      }) => {
        if (!isMountedRef.current) {
          return;
        }
        setMessages((prev) => [
          ...prev.filter((m) => m.id !== optimisticId),
          userMessage,
          assistantMessage,
        ]);
        setSelectedAssistantId(assistantMessage.id);
        setExpandedCitations({});
        if (refreshedConversations) {
          setConversations(refreshedConversations);
        }
      },
      onConflict: (classified, reloadedMessages) => {
        if (!isMountedRef.current) {
          return;
        }
        setConflictError(classified.message);
        setQuestionInput((prev) => (prev.trim() ? prev : trimmed));
        if (reloadedMessages) {
          setMessages(reloadedMessages);
        } else {
          setMessages((prev) => prev.filter((m) => !m.isOptimistic));
        }
      },
      onNotFound: (classified, refreshedConversations) => {
        if (!isMountedRef.current) {
          return;
        }
        setError(classified.message);
        setQuestionInput((prev) => (prev.trim() ? prev : trimmed));
        setActiveConversationId(null);
        setMessages([]);
        setSelectedAssistantId(null);
        if (refreshedConversations) {
          setConversations(refreshedConversations);
        }
      },
      onFailure: (classified, reloadedMessages) => {
        if (!isMountedRef.current) {
          return;
        }
        setError(classified.message);
        setQuestionInput((prev) => (prev.trim() ? prev : trimmed));
        if (reloadedMessages) {
          setMessages(reloadedMessages);
        } else {
          setMessages((prev) =>
            prev.map((m) =>
              m.isOptimistic ? { ...m, turn_status: "failed", isOptimistic: false } : m
            )
          );
        }
      },
      onComplete: () => {
        if (sendAbortRef.current === controller) {
          sendAbortRef.current = null;
        }
        inFlightRef.current = false;
        if (isMountedRef.current) {
          setIsSending(false);
        }
      },
    });
  }

  function toggleCitationExpand(key) {
    setExpandedCitations((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  }

  const selectedMeta = getAssistantStatusMeta(selectedMessage);
  const activeCitations = getMessageCitations(selectedMessage);
  const hasDesktopCitations = activeCitations.length > 0;

  function renderSourceReferencesBody() {
    if (!selectedMessage) {
      return (
        <p className="mt-3.5 text-xs text-[#5A657D] leading-relaxed">
          Retrieved PDF filenames, exact page numbers, and matching excerpts supporting the
          selected answer will appear here.
        </p>
      );
    }
    if (selectedMeta.isWarning && activeCitations.length === 0) {
      return (
        <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50/70 p-4 text-xs text-amber-800 space-y-1">
          <p className="font-semibold">{selectedMeta.label}</p>
          <p className="text-amber-700 leading-relaxed">
            {selectedMeta.hint || "No source citations were returned for this response."}
          </p>
        </div>
      );
    }
    if (activeCitations.length === 0) {
      return (
        <p className="mt-3.5 text-xs text-[#5A657D] leading-relaxed">
          No citations were returned for this response.
        </p>
      );
    }

    return (
      <div className="mt-3.5 space-y-3 overflow-y-auto pr-0.5">
        {activeCitations.map((citation, index) => {
          const key = `${citation.document_id}-${citation.page_number}-${citation.chunk_index}-${index}`;
          const snippet = typeof citation.snippet === "string" ? citation.snippet : "";
          const isLong = snippet.length > SNIPPET_COLLAPSE_THRESHOLD;
          const isExpanded = Boolean(expandedCitations[key]);
          const shownSnippet =
            isLong && !isExpanded
              ? `${snippet.slice(0, SNIPPET_COLLAPSE_THRESHOLD).trimEnd()}...`
              : snippet;

          return (
            <div
              key={key}
              className="rounded-2xl border border-[#ECEFF8] bg-[#F8FAFF] p-3.5 space-y-2"
            >
              <div className="flex items-start justify-between gap-2">
                <p
                  className="text-xs font-semibold text-[#26324A] break-all"
                  title={citation.filename}
                >
                  {citation.filename}
                </p>
                <span className="shrink-0 rounded-lg border border-[#DCE2FA] bg-[#EEF1FD] px-2 py-0.5 text-[11px] font-medium text-[#5663D1]">
                  Page {citation.page_number}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#5A657D]">
                <span>Chunk #{citation.chunk_index}</span>
                <span>·</span>
                <span>
                  Score:{" "}
                  {typeof citation.score === "number"
                    ? citation.score.toFixed(3)
                    : citation.score}
                </span>
              </div>

              {snippet && (
                <div className="rounded-xl border border-[#E7EBF5] bg-white p-2.5 text-xs text-[#26324A]/85 leading-relaxed space-y-1.5">
                  <p>&ldquo;{shownSnippet}&rdquo;</p>
                  {isLong && (
                    <button
                      type="button"
                      onClick={() => toggleCitationExpand(key)}
                      className="text-[11px] font-medium text-[#5663D1] hover:text-[#4350BE] cursor-pointer"
                    >
                      {isExpanded ? "Show less" : "Show more"}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2.5">
      {conflictError && (
        <div
          role="alert"
          className="shrink-0 flex items-start justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800 shadow-2xs"
        >
          <div>
            <p className="font-semibold text-amber-900">Conversation busy</p>
            <p className="mt-0.5 text-xs text-amber-700">{conflictError}</p>
          </div>
          <button
            type="button"
            onClick={() => setConflictError(null)}
            className="rounded-lg border border-amber-200 bg-white px-2.5 py-1 text-xs font-medium text-amber-700 hover:bg-amber-50 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="shrink-0 flex items-start justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-800 shadow-2xs"
        >
          <div>
            <p className="font-semibold text-rose-900">Request failed</p>
            <p className="mt-0.5 text-xs text-rose-700">{error}</p>
          </div>
          <button
            type="button"
            onClick={() => setError(null)}
            className="rounded-lg border border-rose-200 bg-white px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="flex-1 min-h-0 rounded-3xl bg-gradient-to-br from-[#E8EFFC] via-[#E2EAFA] to-[#DCE5F8] p-2.5 sm:p-4 shadow-[0_10px_35px_rgba(38,50,74,0.06)] flex flex-col lg:flex-row gap-3 sm:gap-4 overflow-hidden">
        <ConversationSidebar
          conversations={conversations}
          activeConversationId={activeConversationId}
          isLoading={isLoadingConversations}
          error={conversationsError}
          isSending={isSending}
          isMobileOpen={isMobileSidebarOpen}
          onCloseMobile={() => setIsMobileSidebarOpen(false)}
          onNewConversation={handleNewConversation}
          onSelectConversation={handleSelectConversation}
          onDeleteConversation={handleDeleteConversation}
          onRetryLoad={loadConversations}
        />

        <div className="flex-1 min-w-0 min-h-0 flex flex-col xl:flex-row gap-3 sm:gap-4">
          {/* Main Chat Panel */}
          <div className="flex-1 min-w-0 min-h-0 flex flex-col rounded-2xl bg-[#EDF3FD] shadow-[0_4px_20px_rgba(38,50,74,0.04)] overflow-hidden">
            <div className="shrink-0 flex items-center justify-between gap-2.5 px-4 sm:px-5 py-3 border-b border-white/80 bg-white/75 backdrop-blur-xs">
              <div className="flex items-center gap-2 min-w-0">
                <button
                  type="button"
                  onClick={() => setIsMobileSidebarOpen(true)}
                  aria-label="Open conversations menu"
                  className="lg:hidden shrink-0 rounded-xl border border-[#DCE2FA] bg-white px-3 py-1.5 text-xs font-medium text-[#26324A] hover:bg-[#F8FAFF] cursor-pointer"
                >
                  Chats
                </button>
                <h2 className="truncate text-sm sm:text-base font-semibold text-[#26324A]">
                  {activeConversation?.title || "New Chat"}
                </h2>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {activeCitations.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setIsMobileSourcesOpen(true)}
                    className="xl:hidden rounded-full border border-[#DCE2FA] bg-white px-3 py-1 text-xs font-medium text-[#5663D1] hover:bg-[#F8FAFF] cursor-pointer"
                  >
                    Sources ({activeCitations.length})
                  </button>
                )}
                <span className="hidden sm:inline-flex rounded-full border border-[#DCE2FA] bg-white px-3 py-1 text-xs font-medium text-[#5663D1]">
                  Agentic RAG
                </span>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto px-3.5 sm:px-6 py-4 sm:py-5 space-y-4">
              {isLoadingHistory ? (
                <div
                  className="h-full min-h-[240px] flex items-center justify-center text-sm text-[#5A657D]"
                  aria-live="polite"
                >
                  Loading conversation history...
                </div>
              ) : messages.length === 0 && !isSending ? (
                <div className="h-full min-h-[240px] flex items-center justify-center text-center px-4">
                  <div className="max-w-md rounded-2xl bg-white/90 px-6 py-7 shadow-[0_4px_20px_rgba(38,50,74,0.05)] space-y-2.5">
                    <div className="mx-auto h-11 w-11 rounded-2xl bg-[#EEF1FD] border border-[#DCE2FA] flex items-center justify-center text-sm font-bold text-[#5663D1]">
                      AI
                    </div>
                    <p className="text-base font-semibold text-[#26324A]">
                      {activeConversationId
                        ? "This conversation has no messages yet"
                        : "Ask anything about your documents"}
                    </p>
                    <p className="text-sm text-[#5A657D] leading-relaxed">
                      Answers are grounded strictly in indexed PDFs, with verified filenames and
                      page references shown alongside each reply.
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  {messages.map((msg) => {
                    if (msg.role === "user") {
                      const userStatus = getUserMessageStatusMeta(msg);
                      return (
                        <div key={msg.id} className="flex flex-col items-end gap-1.5">
                          <div className="flex items-start justify-end gap-2.5 max-w-[88%]">
                            <div
                              className={`rounded-2xl rounded-br-sm px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words shadow-[0_2px_6px_rgba(38,50,74,0.04)] ${
                                userStatus.isFailed
                                  ? "border border-rose-200 bg-rose-50/90 text-rose-900"
                                  : "border border-[#D4DCF8] bg-[#E3E8FB] text-[#26324A]"
                              }`}
                            >
                              {msg.content || msg.text}
                            </div>
                            <span
                              aria-hidden="true"
                              className="shrink-0 mt-0.5 h-7 w-7 rounded-full bg-[#737FE8] text-white text-[11px] font-semibold flex items-center justify-center shadow-2xs"
                            >
                              U
                            </span>
                          </div>
                          {userStatus.label && (
                            <span
                              className={`mr-9 inline-flex items-center rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${userStatus.badgeClass}`}
                            >
                              {userStatus.label}
                            </span>
                          )}
                        </div>
                      );
                    }

                    const statusMeta = getAssistantStatusMeta(msg);
                    const isSelected = selectedMessage?.id === msg.id;
                    const citations = getMessageCitations(msg);
                    const displayAnswer = getDisplayAnswerText(msg);

                    return (
                      <div key={msg.id} className="flex items-start justify-start gap-2.5">
                        <span
                          aria-hidden="true"
                          className="shrink-0 mt-1 h-7 w-7 rounded-full bg-white border border-[#DCE2FA] text-[#5663D1] text-[11px] font-bold flex items-center justify-center shadow-2xs"
                        >
                          AI
                        </span>
                        <div
                          onClick={() => setSelectedAssistantId(msg.id)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setSelectedAssistantId(msg.id);
                            }
                          }}
                          className={`w-full max-w-[90%] rounded-2xl rounded-bl-sm border p-4 text-sm transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#737FE8]/40 cursor-pointer ${
                            isSelected ? statusMeta.cardClassSelected : statusMeta.cardClassDefault
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${statusMeta.badgeClass}`}
                              >
                                {statusMeta.label}
                              </span>
                              {typeof msg.attempts_used === "number" && msg.attempts_used > 0 && (
                                <span className="text-[11px] text-[#5A657D]">
                                  {msg.attempts_used}{" "}
                                  {msg.attempts_used === 1 ? "attempt" : "attempts"}
                                </span>
                              )}
                            </div>

                            <span className="text-xs text-[#5A657D]">
                              {citations.length}{" "}
                              {citations.length === 1 ? "citation" : "citations"}
                              {typeof msg.retrieved_chunks_count === "number" &&
                                ` · ${msg.retrieved_chunks_count} ${
                                  msg.retrieved_chunks_count === 1 ? "chunk" : "chunks"
                                } retrieved`}
                            </span>
                          </div>

                          {displayAnswer && (
                            <p className="text-[#26324A] leading-relaxed whitespace-pre-wrap break-words">
                              {displayAnswer}
                            </p>
                          )}

                          {msg.clarification_question &&
                            msg.answer &&
                            msg.clarification_question !== msg.answer && (
                              <p className="mt-2.5 rounded-xl border border-sky-200 bg-sky-50/70 px-3 py-2 text-xs text-sky-800">
                                {msg.clarification_question}
                              </p>
                            )}

                          {msg.final_query && msg.final_query !== msg.question && (
                            <p className="mt-2.5 text-xs text-[#5A657D]">
                              Searched query:{" "}
                              <span className="font-medium text-[#26324A]">{msg.final_query}</span>
                            </p>
                          )}

                          {statusMeta.hint && (
                            <p className="mt-2 text-xs text-amber-800">{statusMeta.hint}</p>
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {isSending && (
                    <div className="flex items-start justify-start gap-2.5" aria-live="polite">
                      <span
                        aria-hidden="true"
                        className="shrink-0 mt-1 h-7 w-7 rounded-full bg-white border border-[#DCE2FA] text-[#5663D1] text-[11px] font-bold flex items-center justify-center shadow-2xs"
                      >
                        AI
                      </span>
                      <div className="rounded-2xl rounded-bl-sm bg-white px-4 py-3 text-sm text-[#5A657D] shadow-[0_2px_8px_rgba(38,50,74,0.06)] flex items-center gap-2.5">
                        <span className="h-2.5 w-2.5 rounded-full bg-[#737FE8] animate-ping" />
                        <span>Running Agentic RAG search and verification...</span>
                      </div>
                    </div>
                  )}
                </>
              )}
              <div ref={messagesEndRef} />
            </div>

            <div className="shrink-0 px-3 sm:px-5 pb-3 sm:pb-4 pt-2 bg-gradient-to-t from-[#EDF3FD] via-[#EDF3FD] to-transparent">
              <form
                onSubmit={handleSubmit}
                className="rounded-2xl border border-white bg-white p-1.5 sm:p-2 shadow-[0_4px_16px_rgba(38,50,74,0.06)] flex items-center gap-2"
              >
                <input
                  type="text"
                  value={questionInput}
                  onChange={(e) => setQuestionInput(e.target.value)}
                  maxLength={2000}
                  disabled={isSending || isLoadingHistory}
                  aria-label="Question input"
                  placeholder="Ask about your documents..."
                  className="flex-1 min-w-0 bg-transparent px-3 py-2 text-sm text-[#26324A] placeholder:text-[#5A657D] focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed"
                />
                <button
                  type="submit"
                  disabled={isSubmitDisabled}
                  className="shrink-0 rounded-xl bg-[#737FE8] px-4 py-2 text-sm font-medium text-white hover:bg-[#6470DE] active:scale-[0.99] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#737FE8]/40 disabled:bg-[#8E9BE8] disabled:text-white disabled:cursor-not-allowed cursor-pointer"
                >
                  {isSending ? "Sending..." : "Send"}
                </button>
              </form>
              {questionInput.length > 1600 && (
                <p className="mt-1.5 text-right text-xs text-[#5A657D]">
                  {questionInput.length} / 2000 characters
                </p>
              )}
            </div>
          </div>

          {/* Desktop Source References Panel (shown only when selected message has citations) */}
          {hasDesktopCitations && (
            <aside
              aria-label="Source References"
              className="hidden xl:flex xl:w-64 shrink-0 flex-col rounded-2xl bg-white shadow-[0_4px_20px_rgba(38,50,74,0.05)] p-4 overflow-hidden"
            >
              <div className="flex items-center justify-between gap-2 pb-3 border-b border-[#E7EBF5]">
                <h3 className="text-sm font-semibold text-[#26324A]">Source References</h3>
                <span className="rounded-full bg-[#EEF1FD] border border-[#DCE2FA] px-2 py-0.5 text-[11px] font-medium text-[#5663D1]">
                  {activeCitations.length}{" "}
                  {activeCitations.length === 1 ? "source" : "sources"}
                </span>
              </div>
              {renderSourceReferencesBody()}
            </aside>
          )}
        </div>
      </div>

      {/* Mobile / Tablet Source References Sheet */}
      {isMobileSourcesOpen && activeCitations.length > 0 && (
        <div
          className="fixed inset-0 z-40 flex items-end xl:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Source References"
        >
          <div
            className="fixed inset-0 bg-[#26324A]/25 backdrop-blur-xs"
            onClick={() => setIsMobileSourcesOpen(false)}
          />
          <div className="relative z-50 w-full max-h-[75dvh] rounded-t-3xl bg-white p-4 shadow-xl flex flex-col">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-[#E7EBF5]">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-[#26324A]">Source References</h3>
                <span className="rounded-full bg-[#EEF1FD] border border-[#DCE2FA] px-2 py-0.5 text-[11px] font-medium text-[#5663D1]">
                  {activeCitations.length}{" "}
                  {activeCitations.length === 1 ? "source" : "sources"}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setIsMobileSourcesOpen(false)}
                className="rounded-xl border border-[#E7EBF5] bg-white px-2.5 py-1 text-xs font-medium text-[#26324A] hover:bg-[#F8FAFF] cursor-pointer"
              >
                Close
              </button>
            </div>
            <div className="flex-1 overflow-y-auto">{renderSourceReferencesBody()}</div>
          </div>
        </div>
      )}
    </div>
  );
}
