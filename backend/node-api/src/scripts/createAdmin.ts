import "dotenv/config";

import readline from "readline";
import { Writable } from "stream";

import { disconnectPrisma } from "../lib/prisma";
import {
  emailSchema,
  fullNameSchema,
  registerPasswordSchema,
} from "../modules/auth/auth.schemas";
import { hashPassword } from "../modules/auth/password.service";
import {
  DuplicateEmailError,
  PrismaUserRepository,
  USER_ROLES,
  type UserRepository,
} from "../modules/auth/user.repository";

export interface CreateAdminCliDeps {
  promptText?: (prompt: string) => Promise<string>;
  promptPassword?: (prompt: string) => Promise<string>;
  userRepository?: UserRepository;
  disconnect?: () => Promise<void>;
  writeOut?: (message: string) => void;
  writeErr?: (message: string) => void;
}

function defaultPromptText(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function defaultPromptPassword(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    let muted = false;
    const mutableStdout = new Writable({
      write(chunk, encoding, callback) {
        if (!muted) {
          process.stdout.write(chunk, encoding);
        }
        callback();
      },
    });

    const rl = readline.createInterface({
      input: process.stdin,
      output: mutableStdout,
      terminal: true,
    });

    rl.question(prompt, (answer) => {
      muted = false;
      process.stdout.write("\n");
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

function validatePasswordPair(password: string, confirmPassword: string): string {
  const parsed = registerPasswordSchema.safeParse(password);
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues[0]?.message ||
        "Password must be between 8 and 128 characters and cannot be blank."
    );
  }
  if (password !== confirmPassword) {
    throw new Error("Passwords do not match.");
  }
  return parsed.data;
}

/**
 * Interactive CLI workflow to create a new active administrator account.
 * Rejects duplicate emails without modifying or promoting existing accounts.
 * Never logs passwords or password hashes.
 */
export async function createAdminCli(
  deps: CreateAdminCliDeps = {}
): Promise<number> {
  const promptText = deps.promptText ?? defaultPromptText;
  const promptPassword = deps.promptPassword ?? defaultPromptPassword;
  const userRepository = deps.userRepository ?? new PrismaUserRepository();
  const disconnect = deps.disconnect ?? disconnectPrisma;
  const writeOut = deps.writeOut ?? ((msg: string) => console.log(msg));
  const writeErr = deps.writeErr ?? ((msg: string) => console.error(msg));

  let email: string;
  let fullName: string | null;
  let password: string;

  try {
    const rawEmail = await promptText("Admin email: ");
    const parsedEmail = emailSchema.safeParse(rawEmail);
    if (!parsedEmail.success) {
      throw new Error(
        parsedEmail.error.issues[0]?.message || "Invalid email address format."
      );
    }
    email = parsedEmail.data;

    const rawFullName = await promptText("Full name (optional): ");
    const parsedFullName = fullNameSchema.safeParse(rawFullName);
    if (!parsedFullName.success) {
      throw new Error(
        parsedFullName.error.issues[0]?.message ||
          "Full name must be 255 characters or fewer."
      );
    }
    fullName = parsedFullName.data;

    const rawPassword = await promptPassword("Password: ");
    const confirmPassword = await promptPassword("Confirm password: ");
    password = validatePasswordPair(rawPassword, confirmPassword);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid input.";
    writeErr(`Error: ${message}`);
    return 1;
  }

  try {
    const existing = await userRepository.findByEmail(email);
    if (existing !== null) {
      writeErr(
        "Error: An account with this email already exists. Existing accounts are not modified or promoted."
      );
      return 1;
    }

    const passwordHash = await hashPassword(password);
    const admin = await userRepository.createUser({
      email,
      passwordHash,
      fullName,
      role: USER_ROLES.ADMIN,
      isActive: true,
    });

    writeOut(
      `Admin user created successfully: ${admin.email} (id=${admin.id}, role=${admin.role})`
    );
    return 0;
  } catch (err) {
    if (err instanceof DuplicateEmailError) {
      writeErr(
        "Error: An account with this email already exists. Existing accounts are not modified or promoted."
      );
      return 1;
    }
    writeErr("Error: Failed to create admin user due to a database error.");
    return 1;
  } finally {
    await disconnect();
  }
}

if (require.main === module) {
  void createAdminCli().then((exitCode) => {
    process.exit(exitCode);
  });
}
