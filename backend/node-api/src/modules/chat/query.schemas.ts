import { z } from "zod";

export const MAX_QUESTION_LENGTH = 2000;

/**
 * Shared request validation matching Python ChatQueryRequest and AgentQueryRequest.
 * Strips any extra client-supplied fields (e.g. user_id, role) so identity cannot be overridden.
 */
export const queryRequestSchema = z
  .object({
    question: z
      .string({
        required_error: "Question is required.",
        invalid_type_error: "Question must be a string.",
      })
      .transform((val) => val.trim())
      .pipe(
        z
          .string()
          .min(1, "Question cannot be empty or whitespace-only.")
          .max(
            MAX_QUESTION_LENGTH,
            `Question must be at most ${MAX_QUESTION_LENGTH} characters.`
          )
      ),
  })
  .strip();

export type QueryRequestInput = z.infer<typeof queryRequestSchema>;

/**
 * Exact Python CitationResponse contract.
 */
export interface CitationResponse {
  document_id: string;
  filename: string;
  page_number: number;
  chunk_index: number;
  score: number;
  snippet: string;
}

/**
 * Exact Python ChatQueryResponse contract (POST /internal/chat/query).
 */
export interface ChatQueryResponse {
  question: string;
  answer: string;
  citations: CitationResponse[];
  used_fallback: boolean;
  retrieved_chunks_count: number;
}

export type AgentQueryStatus =
  | "answered"
  | "clarification_needed"
  | "invalid_query"
  | "abstained"
  | "error";

/**
 * Exact Python AgentQueryResponse contract (POST /internal/agent/query).
 */
export interface AgentQueryResponse {
  status: AgentQueryStatus;
  original_question: string;
  final_query: string | null;
  answer: string;
  citations: CitationResponse[];
  clarification_question: string | null;
  reason: string | null;
  used_fallback: boolean;
  retrieved_chunks_count: number;
  attempts_used: number;
}
