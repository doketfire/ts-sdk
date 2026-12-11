/**
 * Public representation of an authenticated Doketfire user.
 */
export interface User {
  id: string
  email: string
  role: string
  verified: boolean
  /** True for guest accounts created via anonymous sign-in (no email/password). */
  anonymous?: boolean
  created_at: number
  updated_at: number
  version: number
}

/**
 * Authenticated caller identity.
 */
export interface Principal {
  id: string
  keyID?: string
  key_id?: string
  role: string
  email: string
  scopes?: string[]
}

/**
 * Token pair returned by register, login, and refresh endpoints.
 */
export interface AuthTokens {
  access_token: string
  refresh_token: string
  token_type?: string
  expires_in: number
}

/**
 * Payload returned by `/api/auth/register`, `/api/auth/login`, and OAuth callback.
 */
export interface AuthResponse {
  user: User
  tokens: AuthTokens
}

/**
 * Result returned by `AuthManager.login` and `AuthManager.register`.
 * Includes both `user` and `principal` (alias) for compatibility.
 */
export interface LoginResult {
  principal: User
  user: User
  tokens: AuthTokens
}

/**
 * Response from `GET /api/auth/me`.
 */
export interface MeResponse {
  user: User
  key_id: string
  scopes: string[] | null
  subject: {
    id: string
    role: string
    email: string
  }
}

/**
 * Public metadata of a scoped API key.
 */
export interface APIKey {
  id: string
  user_id?: string
  name: string
  prefix: string
  scopes: string[]
  expires_at?: number
  revoked_at?: number
  last_used_at?: number
  created_at: number
}

/**
 * API key creation response; `token` is only returned once on creation.
 */
export interface CreatedAPIKey extends APIKey {
  token: string
}

/**
 * Request payload for creating an API key.
 */
export interface CreateAPIKeyInput {
  name: string
  scopes?: string[]
  ttl_seconds?: number
}

/**
 * Response from `GET /api/auth/oauth/{provider}`.
 */
export interface OAuthStart {
  provider: string
  url: string
  state: string
}

/**
 * Request payload for minting a custom token (admin or API-key callers only).
 * Non-registered claims are propagated into the exchanged access token.
 */
export interface CreateCustomTokenInput {
  uid: string
  claims?: Record<string, unknown>
  ttl_seconds?: number
}

/**
 * Self-service view of one refresh-token session (`GET /api/auth/sessions`).
 */
export interface OwnSession {
  id: string
  family_id: string
  created_at: number
  expires_at: number
  last_used_at?: number
}

/**
 * Response from `GET /api/auth/methods`: the sign-in methods this server offers.
 */
export interface AuthMethods {
  password: boolean
  anonymous: boolean
  oauth: string[]
}

/**
 * Response from `POST /api/auth/custom-token`.
 */
export interface CustomTokenResult {
  token: string
  token_type: string
  expires_in: number
  uid: string
}
