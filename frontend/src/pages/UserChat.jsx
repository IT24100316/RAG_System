import { useEffect, useRef, useState } from "react";
import { queryAgent, queryChat } from "../api/chat.js";
import {
  DEFAULT_RAG_MODE,
  RAG_MODES,
  getAssistantStatusMeta,
  getDisplayAnswerText,
  getMessageCitations,
  submitChatQuery,
} from "../utils/chatHelpers.js";

export default function UserChat() {
  const [ragMode, setRagMode] = useState(DEFAULT_RAG_MODE);
  const [questionInput, setQuestionInput] = useState("");
  const [messages, setMessages] = useState([]);
  const [selectedAssistantId, setSelectedAssistantId] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState(null);

  const inFlightRef = useRef(false);
  const abortControllerRef = useRef(null);
  const isMountedRef = useRef(true);
  const messagesEndRef = useRef(null);

  const trimmedInput = questionInput.trim();
  const isSubmitDisabled = isLoading || trimmedInput.length === 0;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, isLoading]);

  const selectedMessage =
    messages.find((m) => m.id === selectedAssistantId && m.role === "assistant") ||
    [...messages].reverse().find((m) => m.role === "assistant") ||
    null;

  async function handleSubmit(event) {
    event.preventDefault();

    if (inFlightRef.current || isLoading) {
      return;
    }

    const trimmed = questionInput.trim();
    if (!trimmed) {
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    inFlightRef.current = true;
    setIsLoading(true);
    setErrorMessage(null);

    const userMsgId = `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const userMessage = {
      id: userMsgId,
      role: "user",
      text: trimmed,
      mode: ragMode,
    };

    setMessages((prev) => [...prev, userMessage]);
    setQuestionInput("");

    try {
      const assistantMessage = await submitChatQuery({
        question: trimmed,
        mode: ragMode,
        queryBasicFn: queryChat,
        queryAgentFn: queryAgent,
        signal: controller.signal,
      });
      if (!isMountedRef.current) {
        return;
      }
      setMessages((prev) => [...prev, assistantMessage]);
      setSelectedAssistantId(assistantMessage.id);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return;
      }
      if (!isMountedRef.current) {
        return;
      }
      const friendly =
        err instanceof Error && err.message
          ? err.message
          : "Something went wrong while querying the knowledge base.";
      setErrorMessage(friendly);
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      inFlightRef.current = false;
      if (isMountedRef.current) {
        setIsLoading(false);
      }
    }
  }

  function handleClearChat() {
    if (isLoading) {
      return;
    }
    setMessages([]);
    setSelectedAssistantId(null);
    setErrorMessage(null);
  }

  const selectedMeta = getAssistantStatusMeta(selectedMessage);
  const activeCitations = getMessageCitations(selectedMessage);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-white">User Chat</h2>
          <p className="text-sm text-slate-400">
            Ask questions grounded in uploaded PDF documents and inspect verified source references.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="RAG query mode"
            className="inline-flex rounded-full border border-slate-700 bg-slate-900 p-0.5"
          >
            <button
              type="button"
              disabled={isLoading}
              aria-pressed={ragMode === RAG_MODES.BASIC}
              onClick={() => setRagMode(RAG_MODES.BASIC)}
              className={`rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${
                ragMode === RAG_MODES.BASIC
                  ? "bg-indigo-600 text-white"
                  : "text-slate-300 hover:text-white"
              }`}
            >
              Basic RAG
            </button>
            <button
              type="button"
              disabled={isLoading}
              aria-pressed={ragMode === RAG_MODES.AGENT}
              onClick={() => setRagMode(RAG_MODES.AGENT)}
              className={`rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${
                ragMode === RAG_MODES.AGENT
                  ? "bg-indigo-600 text-white"
                  : "text-slate-300 hover:text-white"
              }`}
            >
              Agentic RAG
            </button>
          </div>

          {messages.length > 0 && (
            <button
              type="button"
              onClick={handleClearChat}
              disabled={isLoading}
              className="rounded-full border border-slate-700 bg-slate-800 px-3 py-1 text-xs font-medium text-slate-300 hover:bg-slate-700 hover:text-white transition-colors disabled:opacity-50 cursor-pointer"
            >
              Clear Chat
            </button>
          )}
          <span className="rounded-full border border-indigo-500/30 bg-indigo-500/10 px-3 py-1 text-xs font-medium text-indigo-300">
            {ragMode === RAG_MODES.AGENT ? "Agentic RAG · Ready" : "Basic RAG · Ready"}
          </span>
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200"
        >
          <div>
            <p className="font-medium text-rose-100">Query failed</p>
            <p className="mt-0.5 text-xs text-rose-200/90">{errorMessage}</p>
          </div>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="rounded-lg border border-rose-500/30 px-2 py-1 text-xs text-rose-200 hover:bg-rose-500/20 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2 rounded-2xl border border-slate-800 bg-slate-900/60 flex flex-col min-h-[460px] max-h-[680px]">
          <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
            {messages.length === 0 && !isLoading ? (
              <div className="h-full min-h-[300px] flex items-center justify-center text-center">
                <div className="max-w-md space-y-2">
                  <p className="text-base font-medium text-slate-200">
                    Ask a question about your knowledge base
                  </p>
                  <p className="text-sm text-slate-400">
                    Answers are generated strictly from indexed PDF documents. Supporting
                    filenames and page numbers appear in the Source References panel.
                  </p>
                </div>
              </div>
            ) : (
              <>
                {messages.map((msg) => {
                  if (msg.role === "user") {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-indigo-600 px-4 py-2.5 text-sm text-white shadow-sm whitespace-pre-wrap break-words">
                          {msg.text}
                        </div>
                      </div>
                    );
                  }

                  const statusMeta = getAssistantStatusMeta(msg);
                  const isSelected = selectedMessage?.id === msg.id;
                  const citations = getMessageCitations(msg);
                  const displayAnswer = getDisplayAnswerText(msg);

                  return (
                    <div key={msg.id} className="flex justify-start">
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
                        className={`w-full max-w-[92%] rounded-2xl rounded-bl-sm border p-4 text-sm transition-colors cursor-pointer ${
                          isSelected ? statusMeta.cardClassSelected : statusMeta.cardClassDefault
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${statusMeta.badgeClass}`}
                            >
                              {statusMeta.label}
                            </span>
                            {msg.mode === RAG_MODES.AGENT && msg.attempts_used > 0 && (
                              <span className="text-[11px] text-slate-400">
                                {msg.attempts_used}{" "}
                                {msg.attempts_used === 1 ? "attempt" : "attempts"}
                              </span>
                            )}
                          </div>

                          <span className="text-xs text-slate-400">
                            {citations.length}{" "}
                            {citations.length === 1 ? "citation" : "citations"} ·{" "}
                            {msg.retrieved_chunks_count}{" "}
                            {msg.retrieved_chunks_count === 1 ? "chunk" : "chunks"} retrieved
                          </span>
                        </div>

                        {displayAnswer && (
                          <p className="text-slate-100 leading-relaxed whitespace-pre-wrap break-words">
                            {displayAnswer}
                          </p>
                        )}

                        {msg.mode === RAG_MODES.AGENT &&
                          msg.clarification_question &&
                          msg.answer &&
                          msg.clarification_question !== msg.answer && (
                            <p className="mt-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-200">
                              {msg.clarification_question}
                            </p>
                          )}

                        {msg.mode === RAG_MODES.AGENT &&
                          msg.final_query &&
                          msg.final_query !== msg.question && (
                            <p className="mt-2 text-xs text-slate-400">
                              Searched query: <span className="text-slate-300">{msg.final_query}</span>
                            </p>
                          )}

                        {statusMeta.hint && (
                          <p className="mt-2 text-xs text-amber-200/80">{statusMeta.hint}</p>
                        )}
                      </div>
                    </div>
                  );
                })}

                {isLoading && (
                  <div className="flex justify-start" aria-live="polite">
                    <div className="rounded-2xl rounded-bl-sm border border-slate-800 bg-slate-950/60 px-4 py-3 text-sm text-slate-300 flex items-center gap-2.5">
                      <span className="h-2.5 w-2.5 rounded-full bg-indigo-400 animate-ping" />
                      <span>
                        {ragMode === RAG_MODES.AGENT
                          ? "Running Agentic RAG search and verification..."
                          : "Searching documents and generating grounded answer..."}
                      </span>
                    </div>
                  </div>
                )}
              </>
            )}
            <div ref={messagesEndRef} />
          </div>

          <form onSubmit={handleSubmit} className="border-t border-slate-800 p-4 space-y-2">
            <div className="flex gap-3">
              <input
                type="text"
                value={questionInput}
                onChange={(e) => setQuestionInput(e.target.value)}
                maxLength={2000}
                disabled={isLoading}
                aria-label="Question input"
                placeholder={
                  ragMode === RAG_MODES.AGENT
                    ? "Ask a question using Agentic RAG..."
                    : "Ask a question about uploaded documents..."
                }
                className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-4 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed"
              />
              <button
                type="submit"
                disabled={isSubmitDisabled}
                className="rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-indigo-500 transition-colors disabled:bg-indigo-600/40 disabled:text-slate-300 disabled:cursor-not-allowed cursor-pointer"
              >
                {isLoading ? "Sending..." : "Send"}
              </button>
            </div>
            {questionInput.length > 1600 && (
              <p className="text-right text-xs text-slate-400">
                {questionInput.length} / 2000 characters
              </p>
            )}
          </form>
        </div>

        <aside className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5 sm:p-6 flex flex-col max-h-[680px]">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-white">Source References</h3>
            {selectedMessage && (
              <span className="text-xs text-slate-400">
                {activeCitations.length}{" "}
                {activeCitations.length === 1 ? "source" : "sources"}
              </span>
            )}
          </div>

          {!selectedMessage ? (
            <p className="mt-3 text-xs text-slate-400 leading-relaxed">
              Retrieved PDF filenames, exact page numbers, and matching excerpts supporting
              the selected answer will appear here.
            </p>
          ) : selectedMeta.isWarning && activeCitations.length === 0 ? (
            <div className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200 space-y-1">
              <p className="font-medium">{selectedMeta.label}</p>
              <p className="text-amber-200/80 leading-relaxed">
                {selectedMeta.hint ||
                  "No source citations were returned for this response."}
              </p>
            </div>
          ) : activeCitations.length === 0 ? (
            <p className="mt-3 text-xs text-slate-400 leading-relaxed">
              No citations were returned for this response.
            </p>
          ) : (
            <div className="mt-4 space-y-3 overflow-y-auto pr-1">
              {activeCitations.map((citation, index) => (
                <div
                  key={`${citation.document_id}-${citation.page_number}-${citation.chunk_index}-${index}`}
                  className="rounded-xl border border-slate-800 bg-slate-950/70 p-3.5 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <p
                      className="text-xs font-semibold text-slate-100 break-all"
                      title={citation.filename}
                    >
                      {citation.filename}
                    </p>
                    <span className="shrink-0 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-[11px] font-medium text-indigo-300">
                      Page {citation.page_number}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                    <span>Chunk #{citation.chunk_index}</span>
                    <span>·</span>
                    <span>
                      Score:{" "}
                      {typeof citation.score === "number"
                        ? citation.score.toFixed(3)
                        : citation.score}
                    </span>
                  </div>

                  {citation.snippet && (
                    <p className="rounded-lg border border-slate-800/80 bg-slate-900/70 p-2.5 text-xs text-slate-300 leading-relaxed">
                      &ldquo;{citation.snippet}&rdquo;
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
