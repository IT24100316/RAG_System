import { Prisma, type PrismaClient } from "@prisma/client";

import { prisma as defaultPrisma } from "../../lib/prisma";
import { isValidUuid } from "./jwt.service";

export const USER_ROLES = {
  USER: "user",
  ADMIN: "admin",
} as const;

export type UserRole = (typeof USER_ROLES)[keyof typeof USER_ROLES];

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  fullName: string | null;
  role: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type SafeUser = Omit<UserRecord, "passwordHash">;

export interface CreateUserInput {
  email: string;
  passwordHash: string;
  fullName?: string | null;
  role: UserRole;
  isActive: boolean;
}

export class DuplicateEmailError extends Error {
  constructor(message = "A user with this email already exists.") {
    super(message);
    this.name = "DuplicateEmailError";
  }
}

export interface UserRepository {
  findByEmail(email: string): Promise<UserRecord | null>;
  findById(id: string): Promise<UserRecord | null>;
  createUser(data: CreateUserInput): Promise<UserRecord>;
}

/**
 * Normalize an email address for consistent storage and case-insensitive lookup.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Strip passwordHash from a database user record before exposing outside auth internals.
 */
export function toSafeUser(user: UserRecord): SafeUser {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    isActive: user.isActive,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    return true;
  }
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "P2002"
  );
}

export class PrismaUserRepository implements UserRepository {
  private readonly prisma: PrismaClient;

  constructor(prismaClient: PrismaClient = defaultPrisma) {
    this.prisma = prismaClient;
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    if (typeof email !== "string" || email.trim().length === 0) {
      return null;
    }
    const normalized = normalizeEmail(email);
    return this.prisma.user.findUnique({
      where: { email: normalized },
    });
  }

  async findById(id: string): Promise<UserRecord | null> {
    if (!isValidUuid(id)) {
      return null;
    }
    return this.prisma.user.findUnique({
      where: { id: id.trim() },
    });
  }

  async createUser(data: CreateUserInput): Promise<UserRecord> {
    const normalized = normalizeEmail(data.email);
    try {
      return await this.prisma.user.create({
        data: {
          email: normalized,
          passwordHash: data.passwordHash,
          fullName: data.fullName ?? null,
          role: data.role,
          isActive: data.isActive,
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new DuplicateEmailError("A user with this email already exists.");
      }
      throw err;
    }
  }
}

const defaultRepository = new PrismaUserRepository(defaultPrisma);

export function findByEmail(email: string): Promise<UserRecord | null> {
  return defaultRepository.findByEmail(email);
}

export function findById(id: string): Promise<UserRecord | null> {
  return defaultRepository.findById(id);
}

export function createUser(data: CreateUserInput): Promise<UserRecord> {
  return defaultRepository.createUser(data);
}
