export interface IntegrationDbEnv {
  TEST_DATABASE_URL?: string;
  DATABASE_URL?: string;
  REQUIRE_DB_INTEGRATION_TESTS?: string;
  ALLOW_DEV_DATABASE_INTEGRATION_TESTS?: string;
  NODE_ENV?: string;
}

export function resolveIntegrationTestDatabaseUrl(
  rawEnv: IntegrationDbEnv
): string | null {
  const testDatabaseUrl = rawEnv.TEST_DATABASE_URL?.trim() || "";
  const devDatabaseUrl = rawEnv.DATABASE_URL?.trim() || "";
  const requireIntegration = rawEnv.REQUIRE_DB_INTEGRATION_TESTS === "true";
  const allowDevDatabase = rawEnv.ALLOW_DEV_DATABASE_INTEGRATION_TESTS === "true";
  const nodeEnv = rawEnv.NODE_ENV?.trim() || "development";

  if (allowDevDatabase && nodeEnv === "production") {
    throw new Error(
      "ALLOW_DEV_DATABASE_INTEGRATION_TESTS=true is forbidden when NODE_ENV=production."
    );
  }

  if (!testDatabaseUrl) {
    if (requireIntegration) {
      throw new Error(
        "REQUIRE_DB_INTEGRATION_TESTS=true requires TEST_DATABASE_URL to be set (no fallback to DATABASE_URL)."
      );
    }
    return null;
  }

  if (devDatabaseUrl && testDatabaseUrl === devDatabaseUrl) {
    if (nodeEnv === "production") {
      throw new Error(
        "TEST_DATABASE_URL must not match DATABASE_URL when NODE_ENV=production."
      );
    }
    if (!allowDevDatabase) {
      throw new Error(
        "TEST_DATABASE_URL must not match DATABASE_URL unless ALLOW_DEV_DATABASE_INTEGRATION_TESTS=true is explicitly set."
      );
    }
  }

  return testDatabaseUrl;
}
