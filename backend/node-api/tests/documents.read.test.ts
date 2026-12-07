import crypto from "crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { AppError } from "../src/middleware/errorHandler";
import { signAccessToken, type JwtConfig } from "../src/modules/auth/jwt.service";
import { hashPassword } from "../src/modules/auth/password.service";
import {
  DuplicateEmailError,
  normalizeEmail,
  USER_ROLES,
  type CreateUserInput,
  type UserRecord,
  type UserRepository,
} from "../src/modules/auth/user.repository";
import {
  PrismaDocumentRepository,
  type DocumentRecord,
  type DocumentRepository,
} from "../src/modules/documents/document.repository";
import {
  DocumentService,
  toDocumentResponse,
} from "../src/modules/documents/document.service";

const TEST_JWT_CONFIG: JwtConfig = {
  JWT_SECRET_KEY: "unit-test-only-docs-jwt-secret-key-32-bytes-minimum",
  JWT_ALGORITHM: "HS256",
  ACCESS_TOKEN_EXPIRE_MINUTES: 60,
};

function makeSampleDocument(overrides: Partial<DocumentRecord> = {}): DocumentRecord {
  const id = overrides.id ?? crypto.randomUUID();
  return {
    id,
    filename: "AI__ML_lecture_3.pdf",
    storageBucket: "rag-documents-dev",
    storagePath: `documents/${id}/AI__ML_lecture_3.pdf`,
    hasStoredFile: true,
    fileSizeBytes: BigInt(1_420_512),
    pageCount: 32,
    chunkCount: 53,
    activeIngestionRunId: crypto.randomUUID(),
    processingClaimId: null,
    processingHeartbeatAt: null,
    status: "indexed",
    errorMessage: null,
    createdAt: new Date("2026-12-07T10:00:00.000Z"),
    updatedAt: new Date("2026-12-07T10:05:00.000Z"),
    ...overrides,
  };
}

class InMemoryUserRepository implements UserRepository {
  private readonly users = new Map<string, UserRecord>();

  async findByEmail(email: string): Promise<UserRecord | null> {
    const normalized = normalizeEmail(email);
    for (const user of this.users.values()) {
      if (user.email === normalized) {
        return user;
      }
    }
    return null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    return this.users.get(id) ?? null;
  }

  async createUser(data: CreateUserInput): Promise<UserRecord> {
    const normalized = normalizeEmail(data.email);
    if (await this.findByEmail(normalized)) {
      throw new DuplicateEmailError();
    }
    const now = new Date();
    const record: UserRecord = {
      id: crypto.randomUUID(),
      email: normalized,
      passwordHash: data.passwordHash,
      fullName: data.fullName ?? null,
      role: data.role,
      isActive: data.isActive,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(record.id, record);
    return record;
  }
}

class InMemoryDocumentRepository implements DocumentRepository {
  private readonly docs: DocumentRecord[];

  constructor(initialDocs: DocumentRecord[] = []) {
    this.docs = [...initialDocs];
  }

  async listAll(): Promise<DocumentRecord[]> {
    return [...this.docs].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
    );
  }

  async findById(id: string): Promise<DocumentRecord | null> {
    return this.docs.find((doc) => doc.id === id) ?? null;
  }
}

describe("PrismaDocumentRepository", () => {
  it("lists documents sorted by createdAt desc and handles empty list", async () => {
    const older = makeSampleDocument({
      filename: "older.pdf",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
    });
    const newer = makeSampleDocument({
      filename: "newer.pdf",
      createdAt: new Date("2026-12-07T12:00:00.000Z"),
    });

    const findMany = vi
      .fn()
      .mockResolvedValueOnce([newer, older])
      .mockResolvedValueOnce([]);
    const fakePrisma = { document: { findMany, findUnique: vi.fn() } };
    const repo = new PrismaDocumentRepository(fakePrisma as never);

    const list = await repo.listAll();
    expect(findMany).toHaveBeenCalledWith({ orderBy: { createdAt: "desc" } });
    expect(list.map((d) => d.filename)).toEqual(["newer.pdf", "older.pdf"]);
    expect(typeof list[0].fileSizeBytes).toBe("bigint");

    const empty = await repo.listAll();
    expect(empty).toEqual([]);
  });

  it("retrieves a document by UUID, returns null when missing, and skips DB on invalid UUID", async () => {
    const doc = makeSampleDocument({ fileSizeBytes: BigInt(9_876_543_210) });
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce(doc)
      .mockResolvedValueOnce(null);
    const fakePrisma = { document: { findMany: vi.fn(), findUnique } };
    const repo = new PrismaDocumentRepository(fakePrisma as never);

    const found = await repo.findById(doc.id);
    expect(found).toEqual(doc);
    expect(found?.fileSizeBytes).toBe(BigInt(9_876_543_210));

    const missingId = crypto.randomUUID();
    const missing = await repo.findById(missingId);
    expect(missing).toBeNull();
    expect(findUnique).toHaveBeenCalledTimes(2);

    const malformed = await repo.findById("not-a-valid-uuid");
    expect(malformed).toBeNull();
    expect(findUnique).toHaveBeenCalledTimes(2);
  });
});

describe("DocumentService & snake_case serialization", () => {
  it("maps exact Python snake_case fields, converts BigInt file_size_bytes, preserves nullables, and excludes unexpected fields", () => {
    const heartbeat = new Date("2026-12-07T11:30:00.000Z");
    const claimId = crypto.randomUUID();
    const runId = crypto.randomUUID();

    const recordWithExtra = Object.assign(
      makeSampleDocument({
        fileSizeBytes: BigInt(4_294_967_296),
        hasStoredFile: true,
        activeIngestionRunId: runId,
        processingClaimId: claimId,
        processingHeartbeatAt: heartbeat,
        errorMessage: null,
      }),
      { internalSecret: "should-never-appear", password_hash: "never" }
    );

    const serialized = toDocumentResponse(recordWithExtra);

    expect(Object.keys(serialized).sort()).toEqual([
      "active_ingestion_run_id",
      "chunk_count",
      "created_at",
      "error_message",
      "file_size_bytes",
      "filename",
      "has_stored_file",
      "id",
      "page_count",
      "processing_claim_id",
      "processing_heartbeat_at",
      "status",
      "storage_bucket",
      "storage_path",
      "updated_at",
    ]);
    expect(serialized.file_size_bytes).toBe(4_294_967_296);
    expect(typeof serialized.file_size_bytes).toBe("number");
    expect(serialized.has_stored_file).toBe(true);
    expect(serialized.active_ingestion_run_id).toBe(runId);
    expect(serialized.processing_claim_id).toBe(claimId);
    expect(serialized.processing_heartbeat_at).toBe("2026-12-07T11:30:00.000Z");
    expect(serialized.created_at).toBe("2026-12-07T10:00:00.000Z");
    expect(serialized.updated_at).toBe("2026-12-07T10:05:00.000Z");
    expect(serialized.error_message).toBeNull();
    expect(() => JSON.stringify(serialized)).not.toThrow();

    const nullableDoc = makeSampleDocument({
      storagePath: null,
      hasStoredFile: false,
      pageCount: null,
      chunkCount: 0,
      activeIngestionRunId: null,
      processingClaimId: null,
      processingHeartbeatAt: null,
      status: "failed",
      errorMessage: "Storage upload failed",
    });
    const nullableSerialized = toDocumentResponse(nullableDoc);
    expect(nullableSerialized.storage_path).toBeNull();
    expect(nullableSerialized.has_stored_file).toBe(false);
    expect(nullableSerialized.page_count).toBeNull();
    expect(nullableSerialized.active_ingestion_run_id).toBeNull();
    expect(nullableSerialized.processing_claim_id).toBeNull();
    expect(nullableSerialized.processing_heartbeat_at).toBeNull();
    expect(nullableSerialized.error_message).toBe("Storage upload failed");
  });

  it("throws 422 on invalid UUID and 404 on missing document", async () => {
    const service = new DocumentService({
      documentRepository: new InMemoryDocumentRepository([]),
    });

    await expect(service.getDocumentById("bad-id")).rejects.toMatchObject({
      statusCode: 422,
    } satisfies Partial<AppError>);

    const missingId = crypto.randomUUID();
    await expect(service.getDocumentById(missingId)).rejects.toMatchObject({
      statusCode: 404,
      message: `Document ${missingId} not found.`,
    } satisfies Partial<AppError>);
  });
});

describe("Admin document read routes (/api/admin/documents)", () => {
  async function setupAppWithUsersAndDocs(docs: DocumentRecord[]) {
    const userRepo = new InMemoryUserRepository();
    const docRepo = new InMemoryDocumentRepository(docs);

    const normalUser = await userRepo.createUser({
      email: "student@example.com",
      passwordHash: await hashPassword("StudentPass#2026!"),
      fullName: "Student User",
      role: USER_ROLES.USER,
      isActive: true,
    });
    const adminUser = await userRepo.createUser({
      email: "admin@example.com",
      passwordHash: await hashPassword("AdminPass#2026!"),
      fullName: "Admin User",
      role: USER_ROLES.ADMIN,
      isActive: true,
    });
    const inactiveAdmin = await userRepo.createUser({
      email: "inactive.admin@example.com",
      passwordHash: await hashPassword("AdminPass#2026!"),
      fullName: "Inactive Admin",
      role: USER_ROLES.ADMIN,
      isActive: false,
    });

    const app = createApp({
      env: {
        FRONTEND_ORIGIN: "http://localhost:5173",
        ...TEST_JWT_CONFIG,
      },
      checkDb: async () => true,
      userRepository: userRepo,
      documentRepository: docRepo,
    });

    return {
      app,
      normalUser,
      adminUser,
      inactiveAdmin,
      normalToken: signAccessToken(normalUser.id, { config: TEST_JWT_CONFIG }),
      adminToken: signAccessToken(adminUser.id, { config: TEST_JWT_CONFIG }),
      inactiveAdminToken: signAccessToken(inactiveAdmin.id, {
        config: TEST_JWT_CONFIG,
      }),
    };
  }

  it("rejects unauthenticated requests with 401 and WWW-Authenticate: Bearer", async () => {
    const doc = makeSampleDocument();
    const { app } = await setupAppWithUsersAndDocs([doc]);

    const rList = await request(app).get("/api/admin/documents");
    expect(rList.status).toBe(401);
    expect(rList.headers["www-authenticate"]).toBe("Bearer");
    expect(rList.body).toEqual({ detail: "Not authenticated.", status_code: 401 });

    const rGet = await request(app).get(`/api/admin/documents/${doc.id}`);
    expect(rGet.status).toBe(401);
    expect(rGet.headers["www-authenticate"]).toBe("Bearer");
  });

  it("rejects normal users (even with forged JWT role=admin) and inactive admins with 403", async () => {
    const doc = makeSampleDocument();
    const { app, normalUser, normalToken, inactiveAdminToken } =
      await setupAppWithUsersAndDocs([doc]);

    const rNormalList = await request(app)
      .get("/api/admin/documents")
      .set("Authorization", `Bearer ${normalToken}`);
    expect(rNormalList.status).toBe(403);
    expect(rNormalList.body).toEqual({
      detail: "Administrator privileges required.",
      status_code: 403,
    });

    const rNormalGet = await request(app)
      .get(`/api/admin/documents/${doc.id}`)
      .set("Authorization", `Bearer ${normalToken}`);
    expect(rNormalGet.status).toBe(403);

    // Forged JWT containing role="admin" for a DB normal user must still be rejected
    const now = Math.floor(Date.now() / 1000);
    const forgedToken = jwt.sign(
      { sub: normalUser.id, role: "admin", iat: now, exp: now + 3600 },
      TEST_JWT_CONFIG.JWT_SECRET_KEY,
      { algorithm: "HS256" }
    );
    const rForged = await request(app)
      .get("/api/admin/documents")
      .set("Authorization", `Bearer ${forgedToken}`);
    expect(rForged.status).toBe(403);

    const rInactive = await request(app)
      .get("/api/admin/documents")
      .set("Authorization", `Bearer ${inactiveAdminToken}`);
    expect(rInactive.status).toBe(403);
    expect(rInactive.body).toEqual({
      detail: "User account is inactive.",
      status_code: 403,
    });
  });

  it("allows admins to list documents newest first with BigInt serialized to JSON number", async () => {
    const older = makeSampleDocument({
      filename: "lecture_1.pdf",
      fileSizeBytes: BigInt(512_000),
      createdAt: new Date("2026-12-06T08:00:00.000Z"),
    });
    const newer = makeSampleDocument({
      filename: "AI__ML_lecture_3.pdf",
      fileSizeBytes: BigInt(2_048_576),
      createdAt: new Date("2026-12-07T14:00:00.000Z"),
    });
    const { app, adminToken } = await setupAppWithUsersAndDocs([older, newer]);

    const res = await request(app)
      .get("/api/admin/documents")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.documents).toHaveLength(2);
    expect(res.body.documents[0].filename).toBe("AI__ML_lecture_3.pdf");
    expect(res.body.documents[0].file_size_bytes).toBe(2_048_576);
    expect(typeof res.body.documents[0].file_size_bytes).toBe("number");
    expect(res.body.documents[1].filename).toBe("lecture_1.pdf");
  });

  it("returns { documents: [], total: 0 } when no documents exist", async () => {
    const { app, adminToken } = await setupAppWithUsersAndDocs([]);

    const res = await request(app)
      .get("/api/admin/documents")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ documents: [], total: 0 });
  });

  it("allows admins to retrieve a single document by ID and returns 404 / 422 appropriately", async () => {
    const doc = makeSampleDocument({
      filename: "AI__ML_lecture_3.pdf",
      fileSizeBytes: BigInt(1_234_567),
      pageCount: 32,
      chunkCount: 53,
    });
    const { app, adminToken } = await setupAppWithUsersAndDocs([doc]);

    const found = await request(app)
      .get(`/api/admin/documents/${doc.id}`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(found.status).toBe(200);
    expect(found.body).toEqual({
      id: doc.id,
      filename: "AI__ML_lecture_3.pdf",
      storage_bucket: "rag-documents-dev",
      storage_path: doc.storagePath,
      has_stored_file: true,
      file_size_bytes: 1_234_567,
      page_count: 32,
      chunk_count: 53,
      active_ingestion_run_id: doc.activeIngestionRunId,
      processing_claim_id: null,
      processing_heartbeat_at: null,
      status: "indexed",
      error_message: null,
      created_at: doc.createdAt.toISOString(),
      updated_at: doc.updatedAt.toISOString(),
    });

    const missingId = crypto.randomUUID();
    const missing = await request(app)
      .get(`/api/admin/documents/${missingId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({
      detail: `Document ${missingId} not found.`,
      status_code: 404,
    });

    const invalid = await request(app)
      .get("/api/admin/documents/not-a-uuid")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(invalid.status).toBe(422);
    expect(invalid.body).toEqual({
      detail: "Invalid document ID format.",
      status_code: 422,
    });
  });
});
