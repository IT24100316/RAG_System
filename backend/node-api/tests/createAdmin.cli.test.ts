import crypto from "crypto";
import { describe, expect, it, vi } from "vitest";

import { verifyPassword } from "../src/modules/auth/password.service";
import {
  DuplicateEmailError,
  normalizeEmail,
  USER_ROLES,
  type CreateUserInput,
  type UserRecord,
  type UserRepository,
} from "../src/modules/auth/user.repository";
import { createAdminCli } from "../src/scripts/createAdmin";

class MockAdminRepository implements UserRepository {
  public readonly users = new Map<string, UserRecord>();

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

function makeQueuePrompt(values: string[]) {
  let index = 0;
  return async () => {
    const val = values[index];
    index += 1;
    return val ?? "";
  };
}

describe("Admin creation CLI (createAdminCli)", () => {
  it("creates an active admin with Argon2id hash, disconnects Prisma, and never prints password", async () => {
    const repo = new MockAdminRepository();
    const disconnect = vi.fn(async () => {});
    const out: string[] = [];
    const err: string[] = [];

    const secretPassword = "AdminSecret#2026!";
    const exitCode = await createAdminCli({
      promptText: makeQueuePrompt(["  Admin.One@Example.COM  ", "  System Admin  "]),
      promptPassword: makeQueuePrompt([secretPassword, secretPassword]),
      userRepository: repo,
      disconnect,
      writeOut: (msg) => out.push(msg),
      writeErr: (msg) => err.push(msg),
    });

    expect(exitCode).toBe(0);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(err).toHaveLength(0);
    expect(out.join("\n")).toContain("admin.one@example.com");
    expect(out.join("\n")).not.toContain(secretPassword);
    expect(out.join("\n")).not.toContain("$argon2");

    const created = await repo.findByEmail("admin.one@example.com");
    expect(created).not.toBeNull();
    expect(created!.role).toBe(USER_ROLES.ADMIN);
    expect(created!.isActive).toBe(true);
    expect(created!.fullName).toBe("System Admin");
    expect(created!.passwordHash).not.toBe(secretPassword);
    expect(created!.passwordHash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(created!.passwordHash, secretPassword)).toBe(true);
  });

  it("rejects mismatched password confirmation without touching the database", async () => {
    const repo = new MockAdminRepository();
    const disconnect = vi.fn(async () => {});
    const err: string[] = [];

    const exitCode = await createAdminCli({
      promptText: makeQueuePrompt(["admin@example.com", "Admin"]),
      promptPassword: makeQueuePrompt(["AdminSecret#2026", "DifferentSecret#2026"]),
      userRepository: repo,
      disconnect,
      writeOut: () => {},
      writeErr: (msg) => err.push(msg),
    });

    expect(exitCode).toBe(1);
    expect(err.join("\n")).toMatch(/do not match/i);
    expect(err.join("\n")).not.toContain("AdminSecret#2026");
    expect(repo.users.size).toBe(0);
  });

  it("rejects invalid email and invalid passwords (short, whitespace-only, >128 chars)", async () => {
    const repo = new MockAdminRepository();
    const err1: string[] = [];

    expect(
      await createAdminCli({
        promptText: makeQueuePrompt(["not-an-email", ""]),
        promptPassword: makeQueuePrompt(["AdminSecret#2026", "AdminSecret#2026"]),
        userRepository: repo,
        disconnect: async () => {},
        writeOut: () => {},
        writeErr: (msg) => err1.push(msg),
      })
    ).toBe(1);
    expect(err1.join("\n")).toMatch(/Invalid email/i);

    const err2: string[] = [];
    expect(
      await createAdminCli({
        promptText: makeQueuePrompt(["admin@example.com", ""]),
        promptPassword: makeQueuePrompt(["short", "short"]),
        userRepository: repo,
        disconnect: async () => {},
        writeOut: () => {},
        writeErr: (msg) => err2.push(msg),
      })
    ).toBe(1);
    expect(err2.join("\n")).toMatch(/8 and 128/i);

    const err3: string[] = [];
    expect(
      await createAdminCli({
        promptText: makeQueuePrompt(["admin@example.com", ""]),
        promptPassword: makeQueuePrompt(["        ", "        "]),
        userRepository: repo,
        disconnect: async () => {},
        writeOut: () => {},
        writeErr: (msg) => err3.push(msg),
      })
    ).toBe(1);
    expect(err3.join("\n")).toMatch(/blank|whitespace/i);

    const longPass = "x".repeat(129);
    const err4: string[] = [];
    expect(
      await createAdminCli({
        promptText: makeQueuePrompt(["admin@example.com", ""]),
        promptPassword: makeQueuePrompt([longPass, longPass]),
        userRepository: repo,
        disconnect: async () => {},
        writeOut: () => {},
        writeErr: (msg) => err4.push(msg),
      })
    ).toBe(1);
    expect(err4.join("\n")).toMatch(/8 and 128/i);
  });

  it("rejects duplicate email and never promotes or modifies an existing normal user", async () => {
    const repo = new MockAdminRepository();
    const original = await repo.createUser({
      email: "regular@example.com",
      passwordHash: "$argon2id$v=19$m=65536,t=3,p=4$kbjyUay1y9GJAAQIIfKxEQ$hb5EyBfM8U/omDVGqqU03Z7rP2pSA69RTt0gXPLBpTA",
      fullName: "Regular User",
      role: USER_ROLES.USER,
      isActive: true,
    });
    const disconnect = vi.fn(async () => {});
    const err: string[] = [];

    const exitCode = await createAdminCli({
      promptText: makeQueuePrompt(["  REGULAR@EXAMPLE.COM  ", "Should Not Promote"]),
      promptPassword: makeQueuePrompt(["AdminSecret#2026", "AdminSecret#2026"]),
      userRepository: repo,
      disconnect,
      writeOut: () => {},
      writeErr: (msg) => err.push(msg),
    });

    expect(exitCode).toBe(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(err.join("\n")).toMatch(/already exists/i);
    expect(err.join("\n")).not.toContain("AdminSecret#2026");

    const unchanged = await repo.findByEmail("regular@example.com");
    expect(unchanged).not.toBeNull();
    expect(unchanged!.id).toBe(original.id);
    expect(unchanged!.role).toBe(USER_ROLES.USER);
    expect(unchanged!.fullName).toBe("Regular User");
    expect(unchanged!.passwordHash).toBe(original.passwordHash);
  });

  it("handles database errors gracefully, never prints password, and always disconnects", async () => {
    const failingRepo: UserRepository = {
      findByEmail: async () => null,
      findById: async () => null,
      createUser: async () => {
        throw new Error("Simulated connection drop");
      },
    };
    const disconnect = vi.fn(async () => {});
    const out: string[] = [];
    const err: string[] = [];

    const secretPassword = "AdminSecret#2026!";
    const exitCode = await createAdminCli({
      promptText: makeQueuePrompt(["db.fail@example.com", "Admin"]),
      promptPassword: makeQueuePrompt([secretPassword, secretPassword]),
      userRepository: failingRepo,
      disconnect,
      writeOut: (msg) => out.push(msg),
      writeErr: (msg) => err.push(msg),
    });

    expect(exitCode).toBe(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(out).toHaveLength(0);
    expect(err.join("\n")).toMatch(/database error/i);
    expect(err.join("\n")).not.toContain(secretPassword);
  });
});
