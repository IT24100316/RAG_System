import cors from "cors";
import express, { type Express, type RequestHandler } from "express";
import helmet from "helmet";

import type { AppEnv } from "./config/env";
import { checkDatabaseHealth } from "./lib/prisma";
import {
  createPythonAiClient,
  type PythonAiClient,
} from "./lib/pythonAiClient";
import {
  createAuthenticateMiddleware,
  requireAdmin,
} from "./middleware/auth.middleware";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";
import { createAuthRouter } from "./modules/auth/auth.routes";
import { AuthService } from "./modules/auth/auth.service";
import type { JwtConfig } from "./modules/auth/jwt.service";
import {
  PrismaUserRepository,
  type UserRepository,
} from "./modules/auth/user.repository";
import { createAgentRouter } from "./modules/chat/agent.routes";
import { AgentService } from "./modules/chat/agent.service";
import { createChatRouter } from "./modules/chat/chat.routes";
import { ChatService } from "./modules/chat/chat.service";
import { PrismaConversationRepository } from "./modules/conversations/conversation.repository";
import { createConversationRouter } from "./modules/conversations/conversation.routes";
import { ConversationService } from "./modules/conversations/conversation.service";
import type { ConversationRepository } from "./modules/conversations/conversation.types";
import { MemoryService } from "./modules/conversations/memory.service";
import { SummaryService } from "./modules/conversations/summary.service";
import {
  PrismaDocumentRepository,
  type DocumentRepository,
} from "./modules/documents/document.repository";
import { createDocumentRouter } from "./modules/documents/document.routes";
import { DocumentService } from "./modules/documents/document.service";
import { createHealthRouter } from "./modules/health/health.routes";
import {
  createPythonHealthChecker,
  type DatabaseHealthChecker,
  type PythonHealthChecker,
} from "./modules/health/health.service";

export interface AppMiddlewareHandles {
  authenticate: RequestHandler;
  requireAdmin: RequestHandler;
}

export interface CreateAppOptions {
  env: Pick<AppEnv, "FRONTEND_ORIGIN"> &
    Partial<JwtConfig> &
    Partial<
      Pick<
        AppEnv,
        | "NODE_ENV"
        | "PYTHON_AI_BASE_URL"
        | "INTERNAL_API_KEY"
        | "CONVERSATION_LOCK_TIMEOUT_MINUTES"
        | "MEMORY_RECENT_TURNS_LIMIT"
      >
    >;
  checkDb?: DatabaseHealthChecker;
  checkPythonHealth?: PythonHealthChecker;
  userRepository?: UserRepository;
  documentRepository?: DocumentRepository;
  conversationRepository?: ConversationRepository;
  pythonAiClient?: PythonAiClient;
  maxUploadSizeMb?: number;
  registerExtraRoutes?: (app: Express, middleware: AppMiddlewareHandles) => void;
}

function resolveOptionalJwtConfig(
  env: Partial<JwtConfig>
): JwtConfig | undefined {
  if (
    env.JWT_SECRET_KEY !== undefined &&
    env.JWT_ALGORITHM !== undefined &&
    env.ACCESS_TOKEN_EXPIRE_MINUTES !== undefined
  ) {
    return {
      JWT_SECRET_KEY: env.JWT_SECRET_KEY,
      JWT_ALGORITHM: env.JWT_ALGORITHM,
      ACCESS_TOKEN_EXPIRE_MINUTES: env.ACCESS_TOKEN_EXPIRE_MINUTES,
    };
  }
  return undefined;
}

export function createApp(options: CreateAppOptions): Express {
  const app = express();
  const allowedOrigins = options.env.FRONTEND_ORIGIN.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.use(helmet());
  app.use(
    cors({
      origin: allowedOrigins.length === 1 ? allowedOrigins[0] : allowedOrigins,
      credentials: true,
    })
  );
  app.use(express.json({ limit: "1mb" }));

  const pythonAiClient =
    options.pythonAiClient ??
    (options.env.PYTHON_AI_BASE_URL && options.env.INTERNAL_API_KEY
      ? createPythonAiClient({
          PYTHON_AI_BASE_URL: options.env.PYTHON_AI_BASE_URL,
          INTERNAL_API_KEY: options.env.INTERNAL_API_KEY,
        })
      : undefined);

  const dbHealthCheck = options.checkDb ?? checkDatabaseHealth;
  const pythonHealthCheck =
    options.checkPythonHealth ??
    createPythonHealthChecker({ pythonAiClient });
  app.use(
    "/api",
    createHealthRouter({
      checkDb: dbHealthCheck,
      checkPythonHealth: pythonHealthCheck,
      environment: options.env.NODE_ENV,
    })
  );

  const userRepository = options.userRepository ?? new PrismaUserRepository();
  const jwtConfig = resolveOptionalJwtConfig(options.env);
  const authService = new AuthService({ userRepository, jwtConfig });
  const authenticate = createAuthenticateMiddleware({
    userRepository,
    jwtConfig,
  });

  app.use("/api/auth", createAuthRouter({ authService, authenticate }));

  const documentRepository =
    options.documentRepository ?? new PrismaDocumentRepository();
  const documentService = new DocumentService({
    documentRepository,
    pythonAiClient,
    maxUploadSizeMb: options.maxUploadSizeMb,
  });
  app.use(
    "/api/admin/documents",
    createDocumentRouter({
      documentService,
      authenticate,
      requireAdmin,
      maxUploadSizeMb: options.maxUploadSizeMb,
    })
  );

  const chatService = new ChatService({ pythonAiClient });
  const agentService = new AgentService({ pythonAiClient });
  app.use("/api/chat", createChatRouter({ chatService, authenticate }));
  app.use("/api/agent", createAgentRouter({ agentService, authenticate }));

  const conversationRepository =
    options.conversationRepository ??
    new PrismaConversationRepository(undefined, {
      lockTimeoutMinutes: options.env.CONVERSATION_LOCK_TIMEOUT_MINUTES,
    });
  const memoryService = new MemoryService({
    conversationRepository,
    recentTurnsLimit: options.env.MEMORY_RECENT_TURNS_LIMIT,
  });
  const summaryService = new SummaryService({
    conversationRepository,
    memoryService,
    pythonAiClient,
  });
  const conversationService = new ConversationService({
    conversationRepository,
    memoryService,
    summaryService,
    pythonAiClient,
    lockTimeoutMinutes: options.env.CONVERSATION_LOCK_TIMEOUT_MINUTES,
  });
  app.use(
    "/api/conversations",
    createConversationRouter({ conversationService, authenticate })
  );

  if (options.registerExtraRoutes) {
    options.registerExtraRoutes(app, { authenticate, requireAdmin });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
