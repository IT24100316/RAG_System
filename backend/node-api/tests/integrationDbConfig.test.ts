import { describe, expect, it } from "vitest";
import { resolveIntegrationTestDatabaseUrl } from "./integrationDbConfig.js";

describe("resolveIntegrationTestDatabaseUrl safety guard", () => {
  const devUrl = "postgresql://user:pass@localhost:5432/dev_db";
  const dedicatedTestUrl = "postgresql://user:pass@localhost:5432/test_db";

  it("returns null when TEST_DATABASE_URL is missing and never falls back to DATABASE_URL", () => {
    expect(
      resolveIntegrationTestDatabaseUrl({
        DATABASE_URL: devUrl,
        NODE_ENV: "development",
      })
    ).toBeNull();
  });

  it("throws when REQUIRE_DB_INTEGRATION_TESTS=true and TEST_DATABASE_URL is missing", () => {
    expect(() =>
      resolveIntegrationTestDatabaseUrl({
        DATABASE_URL: devUrl,
        REQUIRE_DB_INTEGRATION_TESTS: "true",
      })
    ).toThrow("REQUIRE_DB_INTEGRATION_TESTS=true requires TEST_DATABASE_URL");
  });

  it("rejects identical TEST_DATABASE_URL and DATABASE_URL by default", () => {
    expect(() =>
      resolveIntegrationTestDatabaseUrl({
        TEST_DATABASE_URL: devUrl,
        DATABASE_URL: devUrl,
        NODE_ENV: "development",
      })
    ).toThrow("ALLOW_DEV_DATABASE_INTEGRATION_TESTS=true");
  });

  it("forbids ALLOW_DEV_DATABASE_INTEGRATION_TESTS=true when NODE_ENV=production", () => {
    expect(() =>
      resolveIntegrationTestDatabaseUrl({
        TEST_DATABASE_URL: devUrl,
        DATABASE_URL: devUrl,
        ALLOW_DEV_DATABASE_INTEGRATION_TESTS: "true",
        NODE_ENV: "production",
      })
    ).toThrow("forbidden when NODE_ENV=production");
  });

  it("allows identical TEST_DATABASE_URL and DATABASE_URL only with explicit non-production opt-in", () => {
    expect(
      resolveIntegrationTestDatabaseUrl({
        TEST_DATABASE_URL: devUrl,
        DATABASE_URL: devUrl,
        ALLOW_DEV_DATABASE_INTEGRATION_TESTS: "true",
        NODE_ENV: "development",
      })
    ).toBe(devUrl);
  });

  it("allows distinct TEST_DATABASE_URL without opt-in", () => {
    expect(
      resolveIntegrationTestDatabaseUrl({
        TEST_DATABASE_URL: dedicatedTestUrl,
        DATABASE_URL: devUrl,
        NODE_ENV: "development",
      })
    ).toBe(dedicatedTestUrl);
  });
});
