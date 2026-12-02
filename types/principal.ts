/**
 * Public representation of an authenticated Doketfire user.
 */
export interface User {
  id: string
  email: string
  role: string
  verified: boolean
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
