import { useEffect, useState } from "react";
import {
  formatConversationTimestamp,
  getConversationInitial,
  groupConversationsByDate,
} from "../utils/conversationController.js";

export default function ConversationSidebar({
  conversations = [],
  activeConversationId = null,
  isLoading = false,
  error = null,
  isSending = false,
  isMobileOpen = false,
  onCloseMobile,
  onNewConversation,
  onSelectConversation,
  onDeleteConversation,
  onRetryLoad,
}) {
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [deleteError, setDeleteError] = useState(null);

  useEffect(() => {
    if (!isMobileOpen) {
      return undefined;
    }
    function handleKeyDown(event) {
      if (event.key === "Escape") {
        onCloseMobile?.();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isMobileOpen, onCloseMobile]);

  async function handleConfirmDelete(conversationId) {
    if (isSending || deletingId) {
      return;
    }
    setDeletingId(conversationId);
    setDeleteError(null);
    try {
      const result = await onDeleteConversation?.(conversationId);
      if (result && result.deleted === false && result.error?.message) {
        setDeleteError(result.error.message);
      } else {
        setConfirmDeleteId(null);
      }
    } catch (err) {
      setDeleteError(
        err instanceof Error && err.message
          ? err.message
          : "Failed to delete conversation."
      );
    } finally {
      setDeletingId(null);
    }
  }

  function renderSidebarContent() {
    const groupedConversations = groupConversationsByDate(conversations);

    return (
      <div className="flex h-full flex-col bg-white p-4">
        <div className="flex items-center justify-between gap-2 pb-3.5 border-b border-[#E7EBF5]">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-[#26324A]">Recent Chats</h3>
            {!isLoading && conversations.length > 0 && (
              <span className="rounded-full bg-[#EEF1FD] px-2 py-0.5 text-[11px] font-semibold text-[#5663D1]">
                {conversations.length}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                onNewConversation?.();
                onCloseMobile?.();
              }}
              disabled={isSending}
              className="rounded-xl bg-[#737FE8] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#6470DE] active:scale-[0.99] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#737FE8]/40 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              + New Chat
            </button>
            {isMobileOpen && (
              <button
                type="button"
                onClick={onCloseMobile}
                aria-label="Close conversations drawer"
                className="lg:hidden rounded-xl border border-[#E7EBF5] bg-white px-2.5 py-1 text-xs font-medium text-[#26324A] hover:bg-[#F8FAFF] cursor-pointer"
              >
                Close
              </button>
            )}
          </div>
        </div>

        {deleteError && (
          <div
            role="alert"
            className="mt-3 rounded-xl border border-rose-200 bg-rose-50/80 px-3 py-2 text-xs text-rose-700 flex items-start justify-between gap-2"
          >
            <span>{deleteError}</span>
            <button
              type="button"
              onClick={() => setDeleteError(null)}
              className="text-[11px] font-medium text-rose-600 hover:text-rose-800 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        <div className="mt-3.5 flex-1 overflow-y-auto space-y-2 pr-0.5">
          {isLoading ? (
            <div className="space-y-2.5 py-1" aria-live="polite">
              <div className="h-14 rounded-2xl bg-white border border-[#E7EBF5] animate-pulse" />
              <div className="h-14 rounded-2xl bg-white border border-[#E7EBF5] animate-pulse" />
              <div className="h-14 rounded-2xl bg-white border border-[#E7EBF5] animate-pulse" />
            </div>
          ) : error ? (
            <div className="rounded-2xl border border-rose-200 bg-rose-50/70 p-3.5 text-xs text-rose-700 space-y-2">
              <p>{error}</p>
              {onRetryLoad && (
                <button
                  type="button"
                  onClick={onRetryLoad}
                  className="rounded-lg border border-rose-200 bg-white px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50 cursor-pointer"
                >
                  Retry
                </button>
              )}
            </div>
          ) : conversations.length === 0 ? (
            <div className="rounded-2xl border border-[#E7EBF5] bg-[#F8FAFF] p-4 text-center text-xs text-[#5A657D] leading-relaxed">
              No conversations yet. Ask a question to start a new chat.
            </div>
          ) : (
            groupedConversations.map((group) => (
              <div key={group.label} className="space-y-1.5">
                <p className="px-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#5A657D]">
                  {group.label}
                </p>
                {group.items.map((conv) => {
                  const isActive = conv.id === activeConversationId;
                  const isConfirming = confirmDeleteId === conv.id;
                  const isDeleting = deletingId === conv.id;
                  const titleText =
                    typeof conv.title === "string" && conv.title.trim()
                      ? conv.title.trim()
                      : "Untitled Conversation";
                  const formattedTime = formatConversationTimestamp(conv.updated_at);
                  const initial = getConversationInitial(titleText);

                  return (
                    <div
                      key={conv.id}
                      className={`group rounded-2xl border transition-all ${
                        isActive
                          ? "border-[#C7D0F6] bg-[#EEF1FD] shadow-[0_2px_8px_rgba(115,127,232,0.12)]"
                          : "border-[#ECEFF8] bg-white hover:border-[#D4DCF5] hover:bg-[#F8FAFF]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 p-2.5">
                        <button
                          type="button"
                          disabled={isSending}
                          onClick={() => {
                            setConfirmDeleteId(null);
                            setDeleteError(null);
                            onSelectConversation?.(conv.id);
                            onCloseMobile?.();
                          }}
                          className="min-w-0 flex-1 flex items-center gap-2.5 text-left focus-visible:outline-none disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                        >
                          <span
                            aria-hidden="true"
                            className={`h-8 w-8 shrink-0 rounded-full flex items-center justify-center text-xs font-semibold ${
                              isActive
                                ? "bg-[#737FE8] text-white"
                                : "bg-[#EEF1FD] text-[#5663D1]"
                            }`}
                          >
                            {initial}
                          </span>
                          <div className="min-w-0 flex-1">
                            <p
                              className="truncate text-xs font-semibold text-[#26324A]"
                              title={titleText}
                            >
                              {titleText}
                            </p>
                            {formattedTime && (
                              <p className="mt-0.5 text-[11px] text-[#5A657D]">{formattedTime}</p>
                            )}
                          </div>
                        </button>

                        {!isConfirming && (
                          <button
                            type="button"
                            disabled={isSending || Boolean(deletingId)}
                            aria-label={`Delete conversation ${titleText}`}
                            onClick={() => {
                              setDeleteError(null);
                              setConfirmDeleteId(conv.id);
                            }}
                            className="shrink-0 rounded-lg px-2 py-1 text-[11px] font-medium text-[#5A657D] sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 focus:opacity-100 hover:bg-rose-50 hover:text-rose-700 transition-all disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            Delete
                          </button>
                        )}
                      </div>

                      {isConfirming && (
                        <div className="border-t border-[#E7EBF5] px-3 py-2 flex items-center justify-between gap-2 bg-[#F8FAFF] rounded-b-2xl">
                          <span className="text-[11px] font-medium text-[#26324A]">
                            Delete chat?
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={isDeleting || isSending}
                              onClick={() => handleConfirmDelete(conv.id)}
                              className="rounded-lg bg-rose-500 px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-rose-600 disabled:opacity-50 cursor-pointer"
                            >
                              {isDeleting ? "Deleting..." : "Confirm"}
                            </button>
                            <button
                              type="button"
                              disabled={isDeleting}
                              onClick={() => setConfirmDeleteId(null)}
                              className="rounded-lg border border-[#E7EBF5] bg-white px-2.5 py-0.5 text-[11px] text-[#26324A] hover:bg-[#F8FAFF] cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      <aside
        aria-label="Conversation history"
        className="hidden lg:flex lg:w-64 xl:w-72 shrink-0 flex-col rounded-2xl bg-white shadow-[0_4px_20px_rgba(38,50,74,0.05)] overflow-hidden"
      >
        {renderSidebarContent()}
      </aside>

      {isMobileOpen && (
        <div
          className="fixed inset-0 z-40 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Conversation history"
        >
          <div
            className="fixed inset-0 bg-[#26324A]/20 backdrop-blur-xs"
            onClick={onCloseMobile}
          />
          <aside className="relative z-50 w-76 max-w-[85vw] h-full shadow-xl rounded-r-2xl bg-white overflow-hidden">
            {renderSidebarContent()}
          </aside>
        </div>
      )}
    </>
  );
}
