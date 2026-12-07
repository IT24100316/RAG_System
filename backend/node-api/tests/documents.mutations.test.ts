import crypto from "crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { PythonAiClient } from "../src/lib/pythonAiClient";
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
import type { DocumentRepository } from "../src/modules/documents/document.repository";

const TEST_JWT_CONFIG: JwtConfig = {
  JWT_SECRET_KEY: "unit-test-only-mutations-jwt-secret-key-32-bytes!",
  JWT_ALGORITHM: "HS256",
  ACCESS_TOKEN_EXPIRE_MINUTES: 60,
};

const TEST_INTERNAL_API_KEY = "unit-test-only-secret-internal-key-never-leak-777";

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

function makePythonDocumentResponse(overrides: Record<string, unknown> = {}) {
  const id = (overrides.id as string) ?? crypto.randomUUID();
  return {
    id,
    filename: "lecture.pdf",
    storage_bucket: "rag-documents-dev",
    storage_path: `documents/${id}/lecture.pdf`,
    has_stored_file: true,
    file_size_bytes: 2048,
    page_count: null,
    chunk_count: 0,
    active_ingestion_run_id: null,
    processing_claim_id: crypto.randomUUID(),
    processing_heartbeat_at: null,
    status: "uploaded",
    error_message: null,
    created_at: "2026-12-07T18:00:00Z",
    updated_at: "2026-12-07T18:00:00Z",
    ...overrides,
  };
}

async function setupMutationApp(fetchImpl: typeof fetch) {
  const userRepo = new InMemoryUserRepository();
  const docRepoSpy: DocumentRepository = {
    listAll: vi.fn(async () => []),
    findById: vi.fn(async () => null),
  };

  const normalUser = await userRepo.createUser({
    email: "normal@example.com",
    passwordHash: await hashPassword("NormalPass#2026!"),
    fullName: "Normal User",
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

  const pythonAiClient = new PythonAiClient({
    baseUrl: "http://127.0.0.1:8001",
    internalApiKey: TEST_INTERNAL_API_KEY,
    fetchImpl,
  });

  const app = createApp({
    env: {
      FRONTEND_ORIGIN: "http://localhost:5173",
      ...TEST_JWT_CONFIG,
    },
    checkDb: async () => true,
    userRepository: userRepo,
    documentRepository: docRepoSpy,
    pythonAiClient,
  });

  const now = Math.floor(Date.now() / 1000);
  const forgedAdminToken = jwt.sign(
    { sub: normalUser.id, role: "admin", iat: now, exp: now + 3600 },
    TEST_JWT_CONFIG.JWT_SECRET_KEY,
    { algorithm: "HS256" }
  );

  return {
    app,
    docRepoSpy,
    normalToken: signAccessToken(normalUser.id, { config: TEST_JWT_CONFIG }),
    adminToken: signAccessToken(adminUser.id, { config: TEST_JWT_CONFIG }),
    forgedAdminToken,
  };
}

// ---------------------------------------------------------------------------
// POST /api/admin/documents/upload
// ---------------------------------------------------------------------------

describe("POST /api/admin/documents/upload", () => {
  it("rejects unauthenticated requests with 401 and normal/forged users with 403 before calling Python", async () => {
    const mockFetch = vi.fn();
    const { app, normalToken, forgedAdminToken } = await setupMutationApp(
      mockFetch as unknown as typeof fetch
    );

    const rUnauth = await request(app)
      .post("/api/admin/documents/upload")
      .attach("file", Buffer.from("%PDF-1.4\nhello%%EOF"), "doc.pdf");
    expect(rUnauth.status).toBe(401);
    expect(rUnauth.headers["www-authenticate"]).toBe("Bearer");

    const rNormal = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${normalToken}`)
      .attach("file", Buffer.from("%PDF-1.4\nhello%%EOF"), "doc.pdf");
    expect(rNormal.status).toBe(403);
    expect(rNormal.body.detail).toBe("Administrator privileges required.");

    const rForged = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${forgedAdminToken}`)
      .attach("file", Buffer.from("%PDF-1.4\nhello%%EOF"), "doc.pdf");
    expect(rForged.status).toBe(403);

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("forwards a valid PDF upload to Python POST /internal/documents/upload with multipart boundary and X-Internal-API-Key, returning 201", async () => {
    const expectedDoc = makePythonDocumentResponse({ filename: "notes.pdf" });
    let capturedUrl = "";
    let capturedMethod = "";
    let capturedHeaders: Record<string, string> = {};
    let serializedContentType = "";
    let serializedBody = "";

    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedMethod = init?.method ?? "";
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;

      const probe = new Request(capturedUrl, {
        method: capturedMethod,
        headers: init?.headers,
        body: init?.body,
      });
      serializedContentType = probe.headers.get("content-type") ?? "";
      serializedBody = await probe.text();

      return new Response(JSON.stringify(expectedDoc), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    });

    const { app, adminToken, docRepoSpy } = await setupMutationApp(
      mockFetch as unknown as typeof fetch
    );

    const res = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.from("%PDF-1.4\nunit test content%%EOF"), {
        filename: "notes.pdf",
        contentType: "application/pdf",
      });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(expectedDoc);
    expect(capturedUrl).toBe("http://127.0.0.1:8001/internal/documents/upload");
    expect(capturedMethod).toBe("POST");
    expect(capturedHeaders["X-Internal-API-Key"]).toBe(TEST_INTERNAL_API_KEY);
    expect(capturedHeaders["Content-Type"]).toBeUndefined();
    expect(serializedContentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
    expect(serializedBody).toContain('name="file"; filename="notes.pdf"');
    expect(serializedBody).toContain("%PDF-1.4");
    expect(docRepoSpy.listAll).not.toHaveBeenCalled();
    expect(docRepoSpy.findById).not.toHaveBeenCalled();
  });

  it("validates missing file (422), unexpected field (422), empty file (400), invalid extension (400), invalid PDF header (400), and >20 MB (413) at the Node boundary", async () => {
    const mockFetch = vi.fn();
    const { app, adminToken } = await setupMutationApp(
      mockFetch as unknown as typeof fetch
    );

    // Missing file -> 422
    const rMissing = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(rMissing.status).toBe(422);
    expect(rMissing.body.status_code).toBe(422);

    // Wrong field name -> 422
    const rWrongField = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("document", Buffer.from("%PDF-1.4\nhi"), "notes.pdf");
    expect(rWrongField.status).toBe(422);

    // Invalid extension -> 400
    const rExt = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.from("%PDF-1.4\nhi"), "notes.txt");
    expect(rExt.status).toBe(400);
    expect(rExt.body.detail).toMatch(/\.pdf/i);

    // Empty file -> 400
    const rEmpty = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.alloc(0), "empty.pdf");
    expect(rEmpty.status).toBe(400);
    expect(rEmpty.body.detail).toMatch(/empty/i);

    // Missing %PDF- magic header -> 400
    const rMagic = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.from("plain text pretending to be pdf"), "fake.pdf");
    expect(rMagic.status).toBe(400);
    expect(rMagic.body.detail).toMatch(/%PDF-/);

    // Oversized (>20 MB) -> 413
    const oversized = Buffer.alloc(20 * 1024 * 1024 + 1, 0x41);
    oversized.write("%PDF-1.4\n", 0, "ascii");
    const rLarge = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", oversized, "huge.pdf");
    expect(rLarge.status).toBe(413);
    expect(rLarge.body).toEqual({
      detail: "File exceeds maximum allowed size of 20 MB.",
      status_code: 413,
    });

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("maps Python upload errors (502/500 with redaction) and timeout (504) safely", async () => {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: `Supabase Storage failed with ${TEST_INTERNAL_API_KEY}`,
            status_code: 502,
          }),
          { status: 502, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockRejectedValueOnce(abortErr);

    const { app, adminToken } = await setupMutationApp(
      mockFetch as unknown as typeof fetch
    );

    const r502 = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.from("%PDF-1.4\nhi"), "notes.pdf");
    expect(r502.status).toBe(502);
    expect(r502.body.status_code).toBe(502);
    expect(JSON.stringify(r502.body)).not.toContain(TEST_INTERNAL_API_KEY);
    expect(r502.body.detail).toContain("[REDACTED]");

    const r504 = await request(app)
      .post("/api/admin/documents/upload")
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.from("%PDF-1.4\nhi"), "notes.pdf");
    expect(r504.status).toBe(504);
    expect(r504.body.status_code).toBe(504);
  });
});

// ---------------------------------------------------------------------------
// POST /api/admin/documents/:documentId/reindex
// ---------------------------------------------------------------------------

describe("POST /api/admin/documents/:documentId/reindex", () => {
  it("enforces 401/403 RBAC and 422 UUID validation before calling Python", async () => {
    const mockFetch = vi.fn();
    const { app, normalToken, adminToken } = await setupMutationApp(
      mockFetch as unknown as typeof fetch
    );
    const docId = crypto.randomUUID();

    const rUnauth = await request(app).post(`/api/admin/documents/${docId}/reindex`);
    expect(rUnauth.status).toBe(401);
    expect(rUnauth.headers["www-authenticate"]).toBe("Bearer");

    const rNormal = await request(app)
      .post(`/api/admin/documents/${docId}/reindex`)
      .set("Authorization", `Bearer ${normalToken}`);
    expect(rNormal.status).toBe(403);

    const rBadUuid = await request(app)
      .post("/api/admin/documents/not-a-uuid/reindex")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(rBadUuid.status).toBe(422);
    expect(rBadUuid.body).toEqual({
      detail: "Invalid document ID format.",
      status_code: 422,
    });

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("forwards admin reindex to Python POST /internal/documents/{id}/reindex and preserves 202, 404, and 409", async () => {
    const docId = crypto.randomUUID();
    const missingId = crypto.randomUUID();
    const busyId = crypto.randomUUID();
    const processingDoc = makePythonDocumentResponse({
      id: docId,
      status: "processing",
    });

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(processingDoc), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ detail: `Document ${missingId} not found.`, status_code: 404 }),
          { status: 404, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: `Document ${busyId} cannot be re-indexed while status is 'processing'.`,
            status_code: 409,
          }),
          { status: 409, headers: { "Content-Type": "application/json" } }
        )
      );

    const { app, adminToken, docRepoSpy } = await setupMutationApp(
      mockFetch as unknown as typeof fetch
    );

    const r202 = await request(app)
      .post(`/api/admin/documents/${docId}/reindex`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(r202.status).toBe(202);
    expect(r202.body).toEqual(processingDoc);

    const [firstUrl, firstInit] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(firstUrl).toBe(`http://127.0.0.1:8001/internal/documents/${docId}/reindex`);
    expect(firstInit.method).toBe("POST");
    expect((firstInit.headers as Record<string, string>)["X-Internal-API-Key"]).toBe(
      TEST_INTERNAL_API_KEY
    );

    const r404 = await request(app)
      .post(`/api/admin/documents/${missingId}/reindex`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(r404.status).toBe(404);
    expect(r404.body.detail).toContain(missingId);

    const r409 = await request(app)
      .post(`/api/admin/documents/${busyId}/reindex`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(r409.status).toBe(409);
    expect(r409.body.detail).toContain("processing");

    expect(docRepoSpy.listAll).not.toHaveBeenCalled();
    expect(docRepoSpy.findById).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/admin/documents/:documentId
// ---------------------------------------------------------------------------

describe("DELETE /api/admin/documents/:documentId", () => {
  it("enforces 401/403 RBAC and 422 UUID validation before calling Python", async () => {
    const mockFetch = vi.fn();
    const { app, normalToken, adminToken } = await setupMutationApp(
      mockFetch as unknown as typeof fetch
    );
    const docId = crypto.randomUUID();

    const rUnauth = await request(app).delete(`/api/admin/documents/${docId}`);
    expect(rUnauth.status).toBe(401);
    expect(rUnauth.headers["www-authenticate"]).toBe("Bearer");

    const rNormal = await request(app)
      .delete(`/api/admin/documents/${docId}`)
      .set("Authorization", `Bearer ${normalToken}`);
    expect(rNormal.status).toBe(403);

    const rBadUuid = await request(app)
      .delete("/api/admin/documents/not-a-uuid")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(rBadUuid.status).toBe(422);
    expect(rBadUuid.body).toEqual({
      detail: "Invalid document ID format.",
      status_code: 422,
    });

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("forwards admin delete to Python DELETE /internal/documents/{id} and preserves 200, 404, 409, and 502 safely", async () => {
    const docId = crypto.randomUUID();
    const missingId = crypto.randomUUID();
    const busyId = crypto.randomUUID();
    const failingId = crypto.randomUUID();

    const deleteResponse = {
      document_id: docId,
      filename: "lecture.pdf",
      status: "deleted",
      detail: "Document, Qdrant vectors, and stored PDF deleted successfully.",
    };

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(deleteResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ detail: `Document ${missingId} not found.`, status_code: 404 }),
          { status: 404, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: `Document ${busyId} cannot be deleted while status is 'processing'.`,
            status_code: 409,
          }),
          { status: 409, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: `Failed to delete document vectors from Qdrant (${TEST_INTERNAL_API_KEY})`,
            status_code: 502,
          }),
          { status: 502, headers: { "Content-Type": "application/json" } }
        )
      );

    const { app, adminToken, docRepoSpy } = await setupMutationApp(
      mockFetch as unknown as typeof fetch
    );

    const r200 = await request(app)
      .delete(`/api/admin/documents/${docId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(r200.status).toBe(200);
    expect(r200.body).toEqual(deleteResponse);

    const [firstUrl, firstInit] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(firstUrl).toBe(`http://127.0.0.1:8001/internal/documents/${docId}`);
    expect(firstInit.method).toBe("DELETE");
    expect((firstInit.headers as Record<string, string>)["X-Internal-API-Key"]).toBe(
      TEST_INTERNAL_API_KEY
    );

    const r404 = await request(app)
      .delete(`/api/admin/documents/${missingId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(r404.status).toBe(404);

    const r409 = await request(app)
      .delete(`/api/admin/documents/${busyId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(r409.status).toBe(409);

    const r502 = await request(app)
      .delete(`/api/admin/documents/${failingId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(r502.status).toBe(502);
    expect(JSON.stringify(r502.body)).not.toContain(TEST_INTERNAL_API_KEY);
    expect(r502.body.detail).toContain("[REDACTED]");

    expect(docRepoSpy.listAll).not.toHaveBeenCalled();
    expect(docRepoSpy.findById).not.toHaveBeenCalled();
  });
});
