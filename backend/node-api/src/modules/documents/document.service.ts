import { AppError } from "../../middleware/errorHandler";
import { isValidUuid } from "../auth/jwt.service";
import {
  PrismaDocumentRepository,
  type DocumentRecord,
  type DocumentRepository,
} from "./document.repository";

/**
 * Python-compatible snake_case metadata representation for an uploaded PDF document.
 */
export interface DocumentResponse {
  id: string;
  filename: string;
  storage_bucket: string;
  storage_path: string | null;
  has_stored_file: boolean;
  file_size_bytes: number;
  page_count: number | null;
  chunk_count: number;
  active_ingestion_run_id: string | null;
  processing_claim_id: string | null;
  processing_heartbeat_at: string | null;
  status: string;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface DocumentListResponse {
  documents: DocumentResponse[];
  total: number;
}

export function bigIntToSafeNumber(value: bigint | number): number {
  if (typeof value === "number") {
    return value;
  }
  if (
    value < BigInt(Number.MIN_SAFE_INTEGER) ||
    value > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new AppError("Document file size exceeds JSON-safe numeric range.", 500);
  }
  return Number(value);
}

/**
 * Map a Prisma Document record strictly to the Python-compatible snake_case response contract.
 * Converts Prisma BigInt fileSizeBytes into a JSON-safe JavaScript Number.
 */
export function toDocumentResponse(record: DocumentRecord): DocumentResponse {
  return {
    id: record.id,
    filename: record.filename,
    storage_bucket: record.storageBucket,
    storage_path: record.storagePath,
    has_stored_file: record.hasStoredFile,
    file_size_bytes: bigIntToSafeNumber(record.fileSizeBytes),
    page_count: record.pageCount,
    chunk_count: record.chunkCount,
    active_ingestion_run_id: record.activeIngestionRunId,
    processing_claim_id: record.processingClaimId,
    processing_heartbeat_at: record.processingHeartbeatAt
      ? record.processingHeartbeatAt.toISOString()
      : null,
    status: record.status,
    error_message: record.errorMessage,
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
  };
}

export interface DocumentServiceOptions {
  documentRepository?: DocumentRepository;
}

export class DocumentService {
  private readonly documentRepository: DocumentRepository;

  constructor(options: DocumentServiceOptions = {}) {
    this.documentRepository =
      options.documentRepository ?? new PrismaDocumentRepository();
  }

  async listDocuments(): Promise<DocumentListResponse> {
    const records = await this.documentRepository.listAll();
    const documents = records.map(toDocumentResponse);
    return {
      documents,
      total: documents.length,
    };
  }

  async getDocumentById(documentId: string): Promise<DocumentResponse> {
    const trimmed = typeof documentId === "string" ? documentId.trim() : "";
    if (!isValidUuid(trimmed)) {
      throw new AppError("Invalid document ID format.", 422);
    }

    const record = await this.documentRepository.findById(trimmed);
    if (record === null) {
      throw new AppError(`Document ${trimmed} not found.`, 404);
    }

    return toDocumentResponse(record);
  }
}
