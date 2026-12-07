import { getEnv } from "../../config/env";
import { AppError } from "../../middleware/errorHandler";
import {
  loginRequestSchema,
  registerRequestSchema,
  toUserResponse,
  type TokenResponse,
  type UserResponse,
} from "./auth.schemas";
import { signAccessToken, TokenError, type JwtConfig } from "./jwt.service";
import { hashPassword, verifyPassword } from "./password.service";
import {
  DuplicateEmailError,
  PrismaUserRepository,
  USER_ROLES,
  type UserRepository,
} from "./user.repository";

const INVALID_CREDENTIALS_DETAIL = "Invalid email or password.";
const DUPLICATE_EMAIL_DETAIL = "An account with this email already exists.";
const INACTIVE_ACCOUNT_DETAIL = "User account is inactive.";

export interface AuthServiceOptions {
  userRepository?: UserRepository;
  jwtConfig?: JwtConfig;
}

export class AuthService {
  private readonly userRepository: UserRepository;
  private readonly jwtConfig?: JwtConfig;

  constructor(options: AuthServiceOptions = {}) {
    this.userRepository = options.userRepository ?? new PrismaUserRepository();
    this.jwtConfig = options.jwtConfig;
  }

  private getJwtConfig(): JwtConfig {
    return this.jwtConfig ?? getEnv();
  }

  /**
   * Register a standard user account (always role="user", isActive=true).
   */
  async register(rawInput: unknown): Promise<UserResponse> {
    const parsed = registerRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      const message =
        parsed.error.issues[0]?.message || "Invalid registration payload.";
      throw new AppError(message, 422);
    }

    const { email, password, full_name } = parsed.data;

    const existing = await this.userRepository.findByEmail(email);
    if (existing !== null) {
      throw new AppError(DUPLICATE_EMAIL_DETAIL, 409);
    }

    const passwordHash = await hashPassword(password);

    try {
      const created = await this.userRepository.createUser({
        email,
        passwordHash,
        fullName: full_name,
        role: USER_ROLES.USER,
        isActive: true,
      });
      return toUserResponse(created);
    } catch (err) {
      if (err instanceof DuplicateEmailError) {
        throw new AppError(DUPLICATE_EMAIL_DETAIL, 409);
      }
      throw err;
    }
  }

  /**
   * Authenticate credentials and issue a signed HS256 JWT access token.
   */
  async login(rawInput: unknown): Promise<TokenResponse> {
    const parsed = loginRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message || "Invalid login payload.";
      throw new AppError(message, 422);
    }

    const { email, password } = parsed.data;
    const user = await this.userRepository.findByEmail(email);

    const passwordMatches =
      user !== null ? await verifyPassword(user.passwordHash, password) : false;

    if (user === null || !passwordMatches) {
      throw new AppError(INVALID_CREDENTIALS_DETAIL, 401);
    }

    if (!user.isActive) {
      throw new AppError(INACTIVE_ACCOUNT_DETAIL, 403);
    }

    const jwtConfig = this.getJwtConfig();
    let accessToken: string;
    try {
      accessToken = signAccessToken(user.id, { config: jwtConfig });
    } catch (err) {
      if (err instanceof TokenError) {
        throw new AppError(
          `Authentication service is not configured: ${err.message}`,
          503
        );
      }
      throw err;
    }

    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: jwtConfig.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
    };
  }
}
