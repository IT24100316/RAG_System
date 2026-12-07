import { createApp } from "./app";
import { getEnv } from "./config/env";
import { disconnectPrisma } from "./lib/prisma";
import { createPythonAiClient } from "./lib/pythonAiClient";

function bootstrap(): void {
  const env = getEnv();
  // Validate Python AI client configuration eagerly at startup without making external calls.
  createPythonAiClient(env);

  const app = createApp({ env });
  const server = app.listen(env.PORT, () => {
    console.log(
      `Node API listening on http://127.0.0.1:${env.PORT} (${env.NODE_ENV})`
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}; shutting down Node API...`);
    server.close(async () => {
      try {
        await disconnectPrisma();
      } finally {
        process.exit(0);
      }
    });
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

bootstrap();
