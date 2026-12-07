import crypto from "crypto";
import jwt from "jsonwebtoken";
import { describe, expect, it } from "vitest";

import {
  signAccessToken,
  TokenError,
  verifyAccessToken,
  type JwtConfig,
} from "../src/modules/auth/jwt.service";

const TEST_JWT_CONFIG: JwtConfig = {
  JWT_SECRET_KEY: "unit-test-only-jwt-secret-key-at-least-32-bytes",
  JWT_ALGORITHM: "HS256",
  ACCESS_TOKEN_EXPIRE_MINUTES: 60,
};

describe("JWT service (HS256)", () => {
  it("signs and verifies a valid token with exact sub, iat, and exp claims and no role claim", () => {
    const userId = crypto.randomUUID();
    const token = signAccessToken(userId, { config: TEST_JWT_CONFIG });

    expect(typeof token).toBe("string");
    expect(token.split(".")).toHaveLength(3);

    const rawDecoded = jwt.decode(token) as Record<string, unknown>;
    expect(Object.keys(rawDecoded).sort()).toEqual(["exp", "iat", "sub"]);
    expect("role" in rawDecoded).toBe(false);

    const verified = verifyAccessToken(token, { config: TEST_JWT_CONFIG });
    expect(verified.sub).toBe(userId);
    expect(typeof verified.iat).toBe("number");
    expect(typeof verified.exp).toBe("number");
    expect(verified.exp - verified.iat).toBe(3600);
  });

  it("supports custom expiration duration consistent with Python expires_delta", () => {
    const userId = crypto.randomUUID();
    const token = signAccessToken(userId, {
      config: TEST_JWT_CONFIG,
      expiresInSeconds: 15 * 60,
    });

    const verified = verifyAccessToken(token, { config: TEST_JWT_CONFIG });
    expect(verified.sub).toBe(userId);
    expect(verified.exp - verified.iat).toBe(900);
  });

  it("rejects expired tokens", () => {
    const userId = crypto.randomUUID();
    const expired = signAccessToken(userId, {
      config: TEST_JWT_CONFIG,
      expiresInSeconds: -10,
    });

    expect(() =>
      verifyAccessToken(expired, { config: TEST_JWT_CONFIG })
    ).toThrow(TokenError);
    expect(() =>
      verifyAccessToken(expired, { config: TEST_JWT_CONFIG })
    ).toThrow(/expired/i);
  });

  it("rejects tokens signed with a different secret", () => {
    const otherConfig: JwtConfig = {
      ...TEST_JWT_CONFIG,
      JWT_SECRET_KEY: "different-unit-test-jwt-secret-key-at-least-32b",
    };
    const token = signAccessToken(crypto.randomUUID(), { config: otherConfig });

    expect(() =>
      verifyAccessToken(token, { config: TEST_JWT_CONFIG })
    ).toThrow(TokenError);
  });

  it("rejects tokens missing sub, iat, or exp claims", () => {
    const now = Math.floor(Date.now() / 1000);
    const future = now + 3600;
    const validUuid = crypto.randomUUID();

    const missingSub = jwt.sign({ iat: now, exp: future }, TEST_JWT_CONFIG.JWT_SECRET_KEY, {
      algorithm: "HS256",
    });
    expect(() =>
      verifyAccessToken(missingSub, { config: TEST_JWT_CONFIG })
    ).toThrow(/subject/i);

    const missingIat = jwt.sign(
      { sub: validUuid, exp: future },
      TEST_JWT_CONFIG.JWT_SECRET_KEY,
      {
        algorithm: "HS256",
        noTimestamp: true,
      }
    );
    expect(() =>
      verifyAccessToken(missingIat, { config: TEST_JWT_CONFIG })
    ).toThrow(/iat/i);

    const missingExp = jwt.sign(
      { sub: validUuid, iat: now },
      TEST_JWT_CONFIG.JWT_SECRET_KEY,
      {
        algorithm: "HS256",
      }
    );
    expect(() =>
      verifyAccessToken(missingExp, { config: TEST_JWT_CONFIG })
    ).toThrow(/exp/i);
  });

  it("rejects invalid UUID subjects on both sign and verify", () => {
    expect(() =>
      signAccessToken("not-a-valid-uuid", { config: TEST_JWT_CONFIG })
    ).toThrow(TokenError);

    const now = Math.floor(Date.now() / 1000);
    const badSubToken = jwt.sign(
      { sub: "not-a-valid-uuid", iat: now, exp: now + 3600 },
      TEST_JWT_CONFIG.JWT_SECRET_KEY,
      { algorithm: "HS256" }
    );
    expect(() =>
      verifyAccessToken(badSubToken, { config: TEST_JWT_CONFIG })
    ).toThrow(/subject/i);
  });

  it("rejects alg: none and HS384 / HS512 tokens", () => {
    const now = Math.floor(Date.now() / 1000);
    const payload = { sub: crypto.randomUUID(), iat: now, exp: now + 3600 };

    // Manually construct an unsigned alg:none JWT
    const b64 = (obj: unknown) =>
      Buffer.from(JSON.stringify(obj)).toString("base64url");
    const algNoneToken = `${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.`;
    expect(() =>
      verifyAccessToken(algNoneToken, { config: TEST_JWT_CONFIG })
    ).toThrow(TokenError);

    // Token signed with HS384
    const hs384Token = jwt.sign(payload, TEST_JWT_CONFIG.JWT_SECRET_KEY, {
      algorithm: "HS384",
    });
    expect(() =>
      verifyAccessToken(hs384Token, { config: TEST_JWT_CONFIG })
    ).toThrow(TokenError);

    // Token signed with HS512
    const hs512Token = jwt.sign(payload, TEST_JWT_CONFIG.JWT_SECRET_KEY, {
      algorithm: "HS512",
    });
    expect(() =>
      verifyAccessToken(hs512Token, { config: TEST_JWT_CONFIG })
    ).toThrow(TokenError);
  });

  it("rejects malformed and empty tokens", () => {
    expect(() =>
      verifyAccessToken("not.a.valid.jwt", { config: TEST_JWT_CONFIG })
    ).toThrow(TokenError);
    expect(() => verifyAccessToken("", { config: TEST_JWT_CONFIG })).toThrow(
      TokenError
    );
    expect(() => verifyAccessToken("   ", { config: TEST_JWT_CONFIG })).toThrow(
      TokenError
    );
  });
});
