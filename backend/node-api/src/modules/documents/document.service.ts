import {
  createPythonAiClient,
  type PythonAiClient,
} from "../../lib/pythonAiClient";
import { AppError } from "../../middleware/errorHandler";
import { isValidUuid } from "../auth/jwt.service";
import {
  PrismaDocumentRepository,
  type DocumentRecord,
  type DocumentRepository,
} from "./document.repository";

export const DEFAULT_MAX_UPLOAD_SIZE_MB = 20;
const PDF_MAGIC_SIGNATURE = Buffer.from("%PDF-", "ascii");
const UPLOAD_TIMEOUT_MS = 60_000;
const REINDEX_TIMEOUT_MS = 30_000;
const DELETE_TIMEOUT_MS = 60_000;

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

/**
 * Python-compatible deletion confirmation payload from DELETE /internal/documents/{id}.
 */
export interface DocumentDeleteResponse {
  document_id: string;
  filename: string;
  status: string;
  detail: string;
}

export interface UploadedPdfFile {
  originalname: string;
  buffer: Buffer;
  mimetype?: string;
}

export function validatePdfUpload(
  file: UploadedPdfFile | undefined,
  maxUploadSizeMb = DEFAULT_MAX_UPLOAD_SIZE_MB
): { filename: string; buffer: Buffer } {
  if (!file) {
    throw new AppError("PDF file is required.", 422);
  }

  const cleanName = (file.originalname || "").trim();
  if (!cleanName.toLowerCase().endsWith(".pdf")) {
    throw new AppError("Only .pdf files are supported.", 400);
  }

  const buffer = file.buffer;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new AppError("Uploaded PDF file is empty.", 400);
  }

  const maxBytes = maxUploadSizeMb * 1024 * 1024;
  if (buffer.length > maxBytes) {
    throw new AppError(
      `File exceeds maximum allowed size of ${maxUploadSizeMb} MB.`,
      413
    );
  }

  const headerSlice = buffer.subarray(0, Math.min(buffer.length, 1024));
  if (!headerSlice.includes(PDF_MAGIC_SIGNATURE)) {
    throw new AppError(
      "Invalid PDF file: missing %PDF- header signature within first 1024 bytes.",
      400
    );
  }

  return { filename: cleanName, buffer };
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
  pythonAiClient?: PythonAiClient;
  resolvePythonAiClient?: () => PythonAiClient;
  maxUploadSizeMb?: number;
}

export class DocumentService {
  private readonly documentRepository: DocumentRepository;
  private readonly pythonAiClient?: PythonAiClient;
  private readonly resolvePythonAiClient: () => PythonAiClient;
  private readonly maxUploadSizeMb: number;

  constructor(options: DocumentServiceOptions = {}) {
    this.documentRepository =
      options.documentRepository ?? new PrismaDocumentRepository();
    this.pythonAiClient = options.pythonAiClient;
    this.resolvePythonAiClient =
      options.resolvePythonAiClient ?? (() => createPythonAiClient());
    this.maxUploadSizeMb = options.maxUploadSizeMb ?? DEFAULT_MAX_UPLOAD_SIZE_MB;
  }

  private getPythonClient(): PythonAiClient {
    return this.pythonAiClient ?? this.resolvePythonAiClient();
  }

  private requireValidDocumentId(documentId: string): string {
    const trimmed = typeof documentId === "string" ? documentId.trim() : "";
    if (!isValidUuid(trimmed)) {
      throw new AppError("Invalid document ID format.", 422);
    }
    return trimmed;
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
    const trimmed = this.requireValidDocumentId(documentId);

    const record = await this.documentRepository.findById(trimmed);
    if (record === null) {
      throw new AppError(`Document ${trimmed} not found.`, 404);
    }

    return toDocumentResponse(record);
  }

  /**
   * Validate an uploaded PDF at the Node boundary and forward it to Python
   * POST /internal/documents/upload via multipart/form-data.
   */
  async uploadDocument(
    file: UploadedPdfFile | undefined
  ): Promise<DocumentResponse> {
    const { filename, buffer } = validatePdfUpload(file, this.maxUploadSizeMb);
    const client = this.getPythonClient();

    return client.requestMultipart<DocumentResponse>("/internal/documents/upload", {
      method: "POST",
      file: {
        fieldName: "file",
        filename,
        content: buffer,
        contentType: "application/pdf",
      },
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });
  }

  /**
   * Validate UUID and forward document re-indexing to Python
   * POST /internal/documents/{documentId}/reindex.
   */
  async reindexDocument(documentId: string): Promise<DocumentResponse> {
    const trimmed = this.requireValidDocumentId(documentId);
    const client = this.getPythonClient();

    return client.request<DocumentResponse>(
      `/internal/documents/${encodeURIComponent(trimmed)}/reindex`,
      {
        method: "POST",
        timeoutMs: REINDEX_TIMEOUT_MS,
      }
    );
  }

  /**
   * Validate UUID and forward complete document deletion to Python
   * DELETE /internal/documents/{documentId}.
   */
  async deleteDocument(documentId: string): Promise<DocumentDeleteResponse> {
    const trimmed = this.requireValidDocumentId(documentId);
    const client = this.getPythonClient();

    return client.request<DocumentDeleteResponse>(
      `/internal/documents/${encodeURIComponent(trimmed)}`,
      {
        method: "DELETE",
        timeoutMs: DELETE_TIMEOUT_MS,
      }
    );
  }
}
