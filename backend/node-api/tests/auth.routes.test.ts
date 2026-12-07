import crypto from "crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import {
  signAccessToken,
  verifyAccessToken,
  type JwtConfig,
} from "../src/modules/auth/jwt.service";
import { hashPassword, verifyPassword } from "../src/modules/auth/password.service";
import {
  DuplicateEmailError,
  normalizeEmail,
  PrismaUserRepository,
  USER_ROLES,
  type CreateUserInput,
  type UserRecord,
  type UserRepository,
} from "../src/modules/auth/user.repository";

const TEST_JWT_CONFIG: JwtConfig = {
  JWT_SECRET_KEY: "unit-test-only-routes-jwt-secret-key-32-bytes-min",
  JWT_ALGORITHM: "HS256",
  ACCESS_TOKEN_EXPIRE_MINUTES: 45,
};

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
    const existing = await this.findByEmail(normalized);
    if (existing) {
      throw new DuplicateEmailError("A user with this email already exists.");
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

function makeTestApp(userRepository: UserRepository = new InMemoryUserRepository()) {
  const app = createApp({
    env: {
      FRONTEND_ORIGIN: "http://localhost:5173",
      ...TEST_JWT_CONFIG,
    },
    checkDb: async () => true,
    userRepository,
    registerExtraRoutes: (instance, { authenticate, requireAdmin }) => {
      instance.get("/api/test-admin-only", authenticate, requireAdmin, (req, res) => {
        res.status(200).json({
          id: req.user?.id,
          role: req.user?.role,
          hasPasswordHash: "passwordHash" in (req.user ?? {}),
        });
      });
    },
  });
  return { app, userRepository };
}

describe("Authentication & RBAC routes (/api/auth/*)", () => {
  it("registers a user with normalized email, Argon2id hash, role=user, and hides password_hash", async () => {
    const repo = new InMemoryUserRepository();
    const { app } = makeTestApp(repo);

    const res = await request(app).post("/api/auth/register").send({
      email: "  Student.One@Example.COM  ",
      password: "StrongPassword#2026",
      full_name: "  Student One  ",
    });

    expect(res.status).toBe(201);
    expect(res.body.email).toBe("student.one@example.com");
    expect(res.body.full_name).toBe("Student One");
    expect(res.body.role).toBe("user");
    expect(res.body.is_active).toBe(true);
    expect(typeof res.body.id).toBe("string");
    expect(typeof res.body.created_at).toBe("string");
    expect("password_hash" in res.body).toBe(false);
    expect("password" in res.body).toBe(false);

    const stored = await repo.findByEmail("student.one@example.com");
    expect(stored).not.toBeNull();
    expect(stored!.passwordHash).not.toBe("StrongPassword#2026");
    expect(stored!.passwordHash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(stored!.passwordHash, "StrongPassword#2026")).toBe(true);
  });

  it("rejects duplicate email registration with 409 including case variants", async () => {
    const { app } = makeTestApp();

    const first = await request(app).post("/api/auth/register").send({
      email: "dup.user@example.com",
      password: "StrongPassword#2026",
    });
    expect(first.status).toBe(201);

    const second = await request(app).post("/api/auth/register").send({
      email: "  DUP.USER@EXAMPLE.COM ",
      password: "AnotherPassword#2026",
    });
    expect(second.status).toBe(409);
    expect(second.body).toEqual({
      detail: "An account with this email already exists.",
      status_code: 409,
    });
  });

  it("maps concurrent duplicate registration Prisma P2002 race condition to 409", async () => {
    const fakePrisma = {
      user: {
        findUnique: async () => null,
        create: async () => {
          const p2002 = Object.assign(new Error("Unique constraint failed"), {
            code: "P2002",
          });
          throw p2002;
        },
      },
    };
    const prismaRepo = new PrismaUserRepository(fakePrisma as never);
    const { app } = makeTestApp(prismaRepo);

    const res = await request(app).post("/api/auth/register").send({
      email: "race@example.com",
      password: "StrongPassword#2026",
    });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      detail: "An account with this email already exists.",
      status_code: 409,
    });
  });

  it("prevents client-supplied role or is_active escalation during public registration", async () => {
    const repo = new InMemoryUserRepository();
    const { app } = makeTestApp(repo);

    const res = await request(app).post("/api/auth/register").send({
      email: "wannabe.admin@example.com",
      password: "StrongPassword#2026",
      role: "admin",
      is_active: false,
    });

    expect(res.status).toBe(201);
    expect(res.body.role).toBe("user");
    expect(res.body.is_active).toBe(true);

    const stored = await repo.findByEmail("wannabe.admin@example.com");
    expect(stored?.role).toBe(USER_ROLES.USER);
    expect(stored?.isActive).toBe(true);
  });

  it("rejects invalid email, short password, and whitespace-only password with 422", async () => {
    const { app } = makeTestApp();

    const badEmail = await request(app).post("/api/auth/register").send({
      email: "not-an-email",
      password: "StrongPassword#2026",
    });
    expect(badEmail.status).toBe(422);
    expect(badEmail.body.status_code).toBe(422);

    const shortPass = await request(app).post("/api/auth/register").send({
      email: "valid@example.com",
      password: "short",
    });
    expect(shortPass.status).toBe(422);

    const whitespacePass = await request(app).post("/api/auth/register").send({
      email: "valid@example.com",
      password: "        ",
    });
    expect(whitespacePass.status).toBe(422);

    const tooLongPass = await request(app).post("/api/auth/register").send({
      email: "valid@example.com",
      password: "a".repeat(129),
    });
    expect(tooLongPass.status).toBe(422);
  });

  it("logs in a registered user and returns a valid HS256 JWT without role claim", async () => {
    const { app } = makeTestApp();

    const reg = await request(app).post("/api/auth/register").send({
      email: "student.login@example.com",
      password: "ValidPassword#2026",
      full_name: "Login Student",
    });
    expect(reg.status).toBe(201);
    const userId = reg.body.id as string;

    const login = await request(app).post("/api/auth/login").send({
      email: "  STUDENT.LOGIN@EXAMPLE.COM  ",
      password: "ValidPassword#2026",
    });

    expect(login.status).toBe(200);
    expect(login.body.token_type).toBe("bearer");
    expect(login.body.expires_in).toBe(45 * 60);
    expect("password_hash" in login.body).toBe(false);
    expect("password" in login.body).toBe(false);

    const rawDecoded = jwt.decode(login.body.access_token) as Record<string, unknown>;
    expect("role" in rawDecoded).toBe(false);

    const claims = verifyAccessToken(login.body.access_token, {
      config: TEST_JWT_CONFIG,
    });
    expect(claims.sub).toBe(userId);
    expect(claims.exp - claims.iat).toBe(45 * 60);
  });

  it("returns identical generic 401 for unknown email and wrong password", async () => {
    const { app } = makeTestApp();

    await request(app).post("/api/auth/register").send({
      email: "known@example.com",
      password: "CorrectPassword#2026",
    });

    const unknown = await request(app).post("/api/auth/login").send({
      email: "unknown@example.com",
      password: "CorrectPassword#2026",
    });
    const wrong = await request(app).post("/api/auth/login").send({
      email: "known@example.com",
      password: "WrongPassword#2026",
    });

    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
    expect(unknown.body.detail).toBe("Invalid email or password.");
  });

  it("returns 401 for inactive user with wrong password and 403 for inactive user with correct password", async () => {
    const repo = new InMemoryUserRepository();
    await repo.createUser({
      email: "inactive@example.com",
      passwordHash: await hashPassword("ValidPassword#2026"),
      fullName: "Inactive User",
      role: USER_ROLES.USER,
      isActive: false,
    });
    const { app } = makeTestApp(repo);

    const wrongPw = await request(app).post("/api/auth/login").send({
      email: "inactive@example.com",
      password: "WrongPassword#2026",
    });
    expect(wrongPw.status).toBe(401);
    expect(wrongPw.body.detail).toBe("Invalid email or password.");

    const rightPw = await request(app).post("/api/auth/login").send({
      email: "inactive@example.com",
      password: "ValidPassword#2026",
    });
    expect(rightPw.status).toBe(403);
    expect(rightPw.body).toEqual({
      detail: "User account is inactive.",
      status_code: 403,
    });
  });

  it("returns authenticated user on GET /api/auth/me without exposing password_hash", async () => {
    const repo = new InMemoryUserRepository();
    const user = await repo.createUser({
      email: "me.user@example.com",
      passwordHash: await hashPassword("ValidPassword#2026"),
      fullName: "Me User",
      role: USER_ROLES.USER,
      isActive: true,
    });
    const { app } = makeTestApp(repo);
    const token = signAccessToken(user.id, { config: TEST_JWT_CONFIG });

    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(user.id);
    expect(res.body.email).toBe("me.user@example.com");
    expect(res.body.full_name).toBe("Me User");
    expect(res.body.role).toBe("user");
    expect(res.body.is_active).toBe(true);
    expect("password_hash" in res.body).toBe(false);
    expect("passwordHash" in res.body).toBe(false);
  });

  it("rejects missing, invalid, expired, non-UUID, and nonexistent-user tokens with 401 and WWW-Authenticate: Bearer", async () => {
    const { app } = makeTestApp();

    const missing = await request(app).get("/api/auth/me");
    expect(missing.status).toBe(401);
    expect(missing.headers["www-authenticate"]).toBe("Bearer");
    expect(missing.body).toEqual({ detail: "Not authenticated.", status_code: 401 });

    const nonBearer = await request(app)
      .get("/api/auth/me")
      .set("Authorization", "Basic dXNlcjpwYXNz");
    expect(nonBearer.status).toBe(401);
    expect(nonBearer.headers["www-authenticate"]).toBe("Bearer");

    const invalid = await request(app)
      .get("/api/auth/me")
      .set("Authorization", "Bearer not.a.jwt");
    expect(invalid.status).toBe(401);
    expect(invalid.headers["www-authenticate"]).toBe("Bearer");
    expect(invalid.body).toEqual({
      detail: "Could not validate credentials.",
      status_code: 401,
    });

    const expiredToken = signAccessToken(crypto.randomUUID(), {
      config: TEST_JWT_CONFIG,
      expiresInSeconds: -5,
    });
    const expired = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${expiredToken}`);
    expect(expired.status).toBe(401);
    expect(expired.headers["www-authenticate"]).toBe("Bearer");

    const now = Math.floor(Date.now() / 1000);
    const badSubToken = jwt.sign(
      { sub: "not-a-uuid", iat: now, exp: now + 3600 },
      TEST_JWT_CONFIG.JWT_SECRET_KEY,
      { algorithm: "HS256" }
    );
    const badSub = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${badSubToken}`);
    expect(badSub.status).toBe(401);
    expect(badSub.headers["www-authenticate"]).toBe("Bearer");

    const ghostToken = signAccessToken(crypto.randomUUID(), {
      config: TEST_JWT_CONFIG,
    });
    const ghost = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${ghostToken}`);
    expect(ghost.status).toBe(401);
    expect(ghost.headers["www-authenticate"]).toBe("Bearer");
  });

  it("rejects inactive accounts on GET /api/auth/me with 403", async () => {
    const repo = new InMemoryUserRepository();
    const inactive = await repo.createUser({
      email: "inactive.me@example.com",
      passwordHash: await hashPassword("ValidPassword#2026"),
      fullName: null,
      role: USER_ROLES.USER,
      isActive: false,
    });
    const { app } = makeTestApp(repo);
    const token = signAccessToken(inactive.id, { config: TEST_JWT_CONFIG });

    const res = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      detail: "User account is inactive.",
      status_code: 403,
    });
  });

  it("enforces requireAdmin using DB role, rejecting forged JWT role=admin claims and allowing DB admins", async () => {
    const repo = new InMemoryUserRepository();
    const normalUser = await repo.createUser({
      email: "normal@example.com",
      passwordHash: await hashPassword("ValidPassword#2026"),
      fullName: "Normal User",
      role: USER_ROLES.USER,
      isActive: true,
    });
    const adminUser = await repo.createUser({
      email: "admin@example.com",
      passwordHash: await hashPassword("ValidPassword#2026"),
      fullName: "Admin User",
      role: USER_ROLES.ADMIN,
      isActive: true,
    });
    const { app } = makeTestApp(repo);

    // Normal user with a forged role="admin" claim in JWT must still be rejected with 403
    const now = Math.floor(Date.now() / 1000);
    const forgedRoleToken = jwt.sign(
      {
        sub: normalUser.id,
        role: "admin",
        iat: now,
        exp: now + 1800,
      },
      TEST_JWT_CONFIG.JWT_SECRET_KEY,
      { algorithm: "HS256" }
    );
    const nonAdminRes = await request(app)
      .get("/api/test-admin-only")
      .set("Authorization", `Bearer ${forgedRoleToken}`);
    expect(nonAdminRes.status).toBe(403);
    expect(nonAdminRes.body).toEqual({
      detail: "Administrator privileges required.",
      status_code: 403,
    });

    // Admin user with standard role-less JWT is allowed via DB role
    const adminToken = signAccessToken(adminUser.id, { config: TEST_JWT_CONFIG });
    const adminRes = await request(app)
      .get("/api/test-admin-only")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body).toEqual({
      id: adminUser.id,
      role: "admin",
      hasPasswordHash: false,
    });
  });
});
