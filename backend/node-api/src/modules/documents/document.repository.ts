import type { PrismaClient } from "@prisma/client";

import { prisma as defaultPrisma } from "../../lib/prisma";
import { isValidUuid } from "../auth/jwt.service";

export interface DocumentRecord {
  id: string;
  filename: string;
  storageBucket: string;
  storagePath: string | null;
  hasStoredFile: boolean;
  fileSizeBytes: bigint;
  pageCount: number | null;
  chunkCount: number;
  activeIngestionRunId: string | null;
  processingClaimId: string | null;
  processingHeartbeatAt: Date | null;
  status: string;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DocumentRepository {
  listAll(): Promise<DocumentRecord[]>;
  findById(id: string): Promise<DocumentRecord | null>;
}

export class PrismaDocumentRepository implements DocumentRepository {
  private readonly prisma: PrismaClient;

  constructor(prismaClient: PrismaClient = defaultPrisma) {
    this.prisma = prismaClient;
  }

  /**
   * Return all uploaded documents ordered newest first (createdAt DESC).
   */
  async listAll(): Promise<DocumentRecord[]> {
    return this.prisma.document.findMany({
      orderBy: { createdAt: "desc" },
    });
  }

  /**
   * Fetch a single document record by UUID, returning null when absent or malformed.
   */
  async findById(id: string): Promise<DocumentRecord | null> {
    if (!isValidUuid(id)) {
      return null;
    }
    return this.prisma.document.findUnique({
      where: { id: id.trim() },
    });
  }
}

const defaultRepository = new PrismaDocumentRepository(defaultPrisma);

export function listDocuments(): Promise<DocumentRecord[]> {
  return defaultRepository.listAll();
}

export function findDocumentById(id: string): Promise<DocumentRecord | null> {
  return defaultRepository.findById(id);
}
