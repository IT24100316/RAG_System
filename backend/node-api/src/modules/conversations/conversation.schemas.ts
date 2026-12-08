import { z } from "zod";

import { isValidUuid } from "../auth/jwt.service";

export const MAX_CONVERSATION_TITLE_LENGTH = 255;
export const MAX_MESSAGE_CONTENT_LENGTH = 2000;
export const DEFAULT_CONVERSATIONS_LIMIT = 20;
export const MAX_CONVERSATIONS_LIMIT = 100;
export const DEFAULT_CONVERSATIONS_OFFSET = 0;

export const conversationTitleSchema = z
  .string({
    required_error: "Title is required.",
    invalid_type_error: "Title must be a string.",
  })
  .transform((val) => val.trim())
  .pipe(
    z
      .string()
      .min(1, "Title cannot be empty or whitespace-only.")
      .max(
        MAX_CONVERSATION_TITLE_LENGTH,
        `Title must be at most ${MAX_CONVERSATION_TITLE_LENGTH} characters.`
      )
  );

export const createConversationSchema = z
  .object({
    title: conversationTitleSchema.optional(),
  })
  .strip();

export type CreateConversationRequest = z.infer<typeof createConversationSchema>;

export const updateConversationTitleSchema = z
  .object({
    title: conversationTitleSchema,
  })
  .strip();

export type UpdateConversationTitleRequest = z.infer<
  typeof updateConversationTitleSchema
>;

export const listConversationsQuerySchema = z
  .object({
    limit: z.coerce
      .number({
        invalid_type_error: "limit must be a valid integer.",
      })
      .int("limit must be an integer.")
      .min(1, "limit must be at least 1.")
      .max(
        MAX_CONVERSATIONS_LIMIT,
        `limit must be at most ${MAX_CONVERSATIONS_LIMIT}.`
      )
      .default(DEFAULT_CONVERSATIONS_LIMIT),
    offset: z.coerce
      .number({
        invalid_type_error: "offset must be a valid integer.",
      })
      .int("offset must be an integer.")
      .min(0, "offset must be 0 or greater.")
      .default(DEFAULT_CONVERSATIONS_OFFSET),
  })
  .strip();

export type ListConversationsQuery = z.infer<typeof listConversationsQuerySchema>;

export const conversationIdParamSchema = z
  .string({
    required_error: "Conversation ID is required.",
    invalid_type_error: "Conversation ID must be a string.",
  })
  .transform((val) => val.trim())
  .refine((val) => isValidUuid(val), "Invalid conversation ID format.");

export const sendMessageSchema = z
  .object({
    content: z
      .string({
        required_error: "Message content is required.",
        invalid_type_error: "Message content must be a string.",
      })
      .transform((val) => val.trim())
      .pipe(
        z
          .string()
          .min(1, "Message content cannot be empty or whitespace-only.")
          .max(
            MAX_MESSAGE_CONTENT_LENGTH,
            `Message content must be at most ${MAX_MESSAGE_CONTENT_LENGTH} characters.`
          )
      ),
  })
  .strip();

export type SendMessageRequest = z.infer<typeof sendMessageSchema>;
