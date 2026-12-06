import { useEffect, useRef, useState } from "react";
import { queryChat } from "../api/chat.js";

function classifyFallback(message) {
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

export default function UserChat() {
  const [questionInput, setQuestionInput] = useState("");
  const [messages, setMessages] = useState([]);
  const [selectedAssistantId, setSelectedAssistantId] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState(null);

  const inFlightRef = useRef(false);
  const messagesEndRef = useRef(null);

  const trimmedInput = questionInput.trim();
  const isSubmitDisabled = isLoading || trimmedInput.length === 0;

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

    inFlightRef.current = true;
    setIsLoading(true);
    setErrorMessage(null);

    const userMsgId = `user-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const userMessage = {
      id: userMsgId,
      role: "user",
      text: trimmed,
    };

    setMessages((prev) => [...prev, userMessage]);
    setQuestionInput("");

    try {
      const data = await queryChat(trimmed);
      const assistantMsgId = `assistant-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const assistantMessage = {
        id: assistantMsgId,
        role: "assistant",
        question: data.question,
        answer: data.answer,
        citations: data.citations,
        used_fallback: data.used_fallback,
        retrieved_chunks_count: data.retrieved_chunks_count,
      };
      setMessages((prev) => [...prev, assistantMessage]);
      setSelectedAssistantId(assistantMsgId);
    } catch (err) {
      const friendly =
        err instanceof Error && err.message
          ? err.message
          : "Something went wrong while querying the knowledge base.";
      setErrorMessage(friendly);
    } finally {
      inFlightRef.current = false;
      setIsLoading(false);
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

  const selectedFallback = classifyFallback(selectedMessage);
  const activeCitations = selectedMessage ? selectedMessage.citations : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-white">User Chat</h2>
          <p className="text-sm text-slate-400">
            Ask questions grounded in uploaded PDF documents and inspect verified source references.
          </p>
        </div>
        <div className="flex items-center gap-2">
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
            RAG Query Pipeline · Ready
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

                  const fallbackInfo = classifyFallback(msg);
                  const isSelected = selectedMessage?.id === msg.id;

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
                          fallbackInfo
                            ? isSelected
                              ? "border-amber-500/50 bg-amber-500/10"
                              : "border-amber-500/30 bg-amber-500/5 hover:border-amber-500/50"
                            : isSelected
                              ? "border-indigo-500/50 bg-slate-950/80"
                              : "border-slate-800 bg-slate-950/60 hover:border-slate-700"
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                          {fallbackInfo ? (
                            <span className="inline-flex items-center rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-200">
                              {fallbackInfo.label}
                            </span>
                          ) : (
                            <span className="inline-flex items-center rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
                              Grounded Answer
                            </span>
                          )}

                          <span className="text-xs text-slate-400">
                            {msg.citations.length}{" "}
                            {msg.citations.length === 1 ? "citation" : "citations"} ·{" "}
                            {msg.retrieved_chunks_count}{" "}
                            {msg.retrieved_chunks_count === 1 ? "chunk" : "chunks"} retrieved
                          </span>
                        </div>

                        <p className="text-slate-100 leading-relaxed whitespace-pre-wrap break-words">
                          {msg.answer}
                        </p>

                        {fallbackInfo && (
                          <p className="mt-2 text-xs text-amber-200/80">{fallbackInfo.hint}</p>
                        )}
                      </div>
                    </div>
                  );
                })}

                {isLoading && (
                  <div className="flex justify-start" aria-live="polite">
                    <div className="rounded-2xl rounded-bl-sm border border-slate-800 bg-slate-950/60 px-4 py-3 text-sm text-slate-300 flex items-center gap-2.5">
                      <span className="h-2.5 w-2.5 rounded-full bg-indigo-400 animate-ping" />
                      <span>Searching documents and generating grounded answer...</span>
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
                placeholder="Ask a question about uploaded documents..."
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
          ) : selectedFallback && activeCitations.length === 0 ? (
            <div className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200 space-y-1">
              <p className="font-medium">{selectedFallback.label}</p>
              <p className="text-amber-200/80 leading-relaxed">
                No source citations are shown because the response used a safe fallback.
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
