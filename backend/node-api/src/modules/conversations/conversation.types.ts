import type { Prisma } from "@prisma/client";

export const MESSAGE_ROLES = {
  USER: "user",
  ASSISTANT: "assistant",
} as const;

export type MessageRole = (typeof MESSAGE_ROLES)[keyof typeof MESSAGE_ROLES];

export const TURN_STATUSES = {
  PROCESSING: "processing",
  COMPLETED: "completed",
  FAILED: "failed",
} as const;

export type TurnStatus = (typeof TURN_STATUSES)[keyof typeof TURN_STATUSES];

export interface ConversationRecord {
  id: string;
  userId: string;
  title: string;
  summaryText: string | null;
  summarizedUntilMessageId: string | null;
  activeRequestId: string | null;
  processingHeartbeatAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  role: string;
  content: string;
  citationsJson: Prisma.JsonValue | null;
  status: string | null;
  sequenceNumber: number;
  turnStatus: string;
  requestId: string | null;
  replyToMessageId: string | null;
  createdAt: Date;
}

export interface CreateConversationInput {
  userId: string;
  title?: string;
}

export interface ListConversationsOptions {
  limit?: number;
  offset?: number;
}

export interface ListConversationsResult {
  conversations: ConversationRecord[];
  total: number;
}

export interface CreateMessageInput {
  conversationId: string;
  userId: string;
  role: MessageRole;
  content: string;
  citationsJson?: Prisma.InputJsonValue | null;
  status?: string | null;
  turnStatus: TurnStatus;
  requestId?: string | null;
  replyToMessageId?: string | null;
}

export interface ListLatestMessagesOptions {
  limit?: number;
}

export interface ClaimConversationInput {
  conversationId: string;
  userId: string;
  requestId: string;
}

export interface ClaimConversationResult {
  conversation: ConversationRecord;
  recoveredFromRequestId: string | null;
  recoveredMessageCount: number;
}

export interface HeartbeatInput {
  conversationId: string;
  userId: string;
  requestId: string;
}

export interface PersistFencedUserMessageInput {
  conversationId: string;
  userId: string;
  requestId: string;
  content: string;
}

export interface MarkUserMessageFailedInput {
  conversationId: string;
  userId: string;
  requestId: string;
  messageId: string;
}

export interface MarkUserMessageFailedResult {
  updated: boolean;
}

export interface PersistFencedAssistantMessageInput {
  conversationId: string;
  userId: string;
  requestId: string;
  content: string;
  citationsJson?: Prisma.InputJsonValue | null;
  status?: string | null;
  turnStatus: TurnStatus;
  replyToMessageId?: string | null;
  markReplyCompleted?: boolean;
}

export interface UpdateFencedSummaryInput {
  conversationId: string;
  userId: string;
  requestId: string;
  summaryText: string;
  summarizedUntilMessageId: string;
}

export interface ReleaseClaimInput {
  conversationId: string;
  userId: string;
  requestId: string;
}

export class ConversationNotFoundError extends Error {
  constructor(message = "Conversation not found.") {
    super(message);
    this.name = "ConversationNotFoundError";
  }
}

export class SequenceAllocationConflictError extends Error {
  constructor(
    message = "Failed to allocate message sequence number due to a concurrent update."
  ) {
    super(message);
    this.name = "SequenceAllocationConflictError";
  }
}

export class ConversationConflictError extends Error {
  public readonly activeRequestId: string | null;

  constructor(
    message = "Conversation is currently processing another request.",
    activeRequestId: string | null = null
  ) {
    super(message);
    this.name = "ConversationConflictError";
    this.activeRequestId = activeRequestId;
  }
}

export class ConversationLockLostError extends Error {
  constructor(
    message = "Conversation processing lock was lost or superseded by another request."
  ) {
    super(message);
    this.name = "ConversationLockLostError";
  }
}

export class InvalidReplyReferenceError extends Error {
  constructor(
    message = "Reply target message does not exist or does not belong to the active user turn."
  ) {
    super(message);
    this.name = "InvalidReplyReferenceError";
  }
}

export interface ConversationRepository {
  createConversation(input: CreateConversationInput): Promise<ConversationRecord>;
  findByIdForUser(
    conversationId: string,
    userId: string
  ): Promise<ConversationRecord | null>;
  listByUser(
    userId: string,
    options?: ListConversationsOptions
  ): Promise<ListConversationsResult>;
  updateTitleForUser(
    conversationId: string,
    userId: string,
    title: string
  ): Promise<ConversationRecord | null>;
  deleteForUser(conversationId: string, userId: string): Promise<boolean>;
  getMetadataForUser(
    conversationId: string,
    userId: string
  ): Promise<ConversationRecord | null>;

  createMessageWithSequence(input: CreateMessageInput): Promise<MessageRecord>;
  listMessagesForConversation(
    conversationId: string,
    userId: string
  ): Promise<MessageRecord[] | null>;
  listMessagesAfterSequence(
    conversationId: string,
    userId: string,
    afterSequenceNumber: number
  ): Promise<MessageRecord[] | null>;
  findMessageByIdForConversation(
    messageId: string,
    conversationId: string,
    userId: string
  ): Promise<MessageRecord | null>;
  listLatestMessages(
    conversationId: string,
    userId: string,
    options?: ListLatestMessagesOptions
  ): Promise<MessageRecord[] | null>;
  getMaxSequenceNumber(
    conversationId: string,
    userId: string
  ): Promise<number | null>;

  claimConversation(
    input: ClaimConversationInput
  ): Promise<ClaimConversationResult>;
  renewHeartbeat(input: HeartbeatInput): Promise<boolean>;
  persistFencedUserMessage(
    input: PersistFencedUserMessageInput
  ): Promise<MessageRecord>;
  markUserMessageFailedIfFenced(
    input: MarkUserMessageFailedInput
  ): Promise<MarkUserMessageFailedResult>;
  persistFencedAssistantMessage(
    input: PersistFencedAssistantMessageInput
  ): Promise<MessageRecord>;
  updateSummaryIfFenced(
    input: UpdateFencedSummaryInput
  ): Promise<ConversationRecord>;
  releaseConversationClaim(input: ReleaseClaimInput): Promise<boolean>;
}
