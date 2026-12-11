import { DoketfireApi } from './api'
import type {
  APIKey,
  AuthMethods,
  AuthResponse,
  AuthTokens,
  CreateAPIKeyInput,
  CreatedAPIKey,
  CreateCustomTokenInput,
  CustomTokenResult,
  LoginResult,
  MeResponse,
  OAuthStart,
  OwnSession,
  User,
} from '../types/principal'

export type {
  APIKey,
  AuthMethods,
  AuthResponse,
  AuthTokens,
  CreateAPIKeyInput,
  CreatedAPIKey,
  CreateCustomTokenInput,
  CustomTokenResult,
  LoginResult,
  MeResponse,
  OAuthStart,
  OwnSession,
  User,
}

/**
 * Manages authentication state, token refresh scheduling, API keys, and OAuth flows.
 */
export class AuthManager {
  private api: DoketfireApi
  private refreshTimeout: ReturnType<typeof setTimeout> | null = null
  private refreshToken: string | null = null

  constructor(api: DoketfireApi) {
    this.api = api
  }

  async register(email: string, password: string): Promise<LoginResult> {
    const res = await this.api.post<AuthResponse>('/api/auth/register', { email, password })
    return this.applyAuthResult(res)
  }

  async login(email: string, password: string): Promise<LoginResult> {
    const res = await this.api.post<AuthResponse & { principal?: User }>('/api/auth/login', {
      email,
      password,
    })
    return this.applyAuthResult(res)
  }

  /**
   * Creates a guest account with no email or password and signs in with it
   * (Firebase `signInAnonymously` analogue). Collection rules decide what
   * guests may do.
   */
  async signInAnonymous(): Promise<LoginResult> {
    const res = await this.api.post<AuthResponse>('/api/auth/anonymous', {})
    return this.applyAuthResult(res)
  }

  /**
   * Mints a custom token for `uid`. Requires an administrator or API-key
   * caller (trusted backends). The account is provisioned on exchange when it
   * does not exist yet.
   */
  async createCustomToken(input: CreateCustomTokenInput): Promise<CustomTokenResult> {
    return this.api.post<CustomTokenResult>('/api/auth/custom-token', input)
  }

  /**
   * Exchanges a custom token for a normal session (Firebase
   * `signInWithCustomToken` analogue). Custom claims are propagated into the
   * access token as `request.auth.claims` server-side.
   */
  async signInWithCustomToken(token: string): Promise<LoginResult> {
    const res = await this.api.post<AuthResponse>('/api/auth/custom-token/exchange', { token })
    return this.applyAuthResult(res)
  }

  async refresh(refreshToken?: string): Promise<AuthTokens> {
    const token = refreshToken ?? this.refreshToken
    if (!token) {
      throw new Error('No refresh token available')
    }
    const res = await this.api.post<AuthTokens | { tokens: AuthTokens }>('/api/auth/refresh', {
      refresh_token: token,
    })
    const tokens = 'tokens' in res ? res.tokens : res
    this.api.setToken(tokens.access_token)
    this.startSessionTracking(tokens.refresh_token, tokens.expires_in)
    return tokens
  }

  async me(): Promise<MeResponse> {
    return this.api.get<MeResponse>('/api/auth/me')
  }

  /** Lists the sign-in methods this server offers (password, anonymous, OAuth providers). */
  async methods(): Promise<AuthMethods> {
    return this.api.get<AuthMethods>('/api/auth/methods')
  }

  async logout(): Promise<void> {
    const refreshToken = this.refreshToken
    try {
      if (refreshToken) {
        await this.api.post('/api/auth/logout', { refresh_token: refreshToken })
      }
    } finally {
      this.dispose()
      this.api.clearToken()
    }
  }

  /**
   * Requests an email change. The backend emails a confirmation token to the
   * new address; the Bearer token attached by `DoketfireApi` identifies the caller.
   */
  async requestEmailChange(newEmail: string): Promise<void> {
    await this.api.post('/api/auth/email-change/request', { email: newEmail })
  }

  /**
   * Confirms an email change with the token from the confirmation email. On
   * success the backend revokes all refresh sessions (including the caller's),
   * so local auth state is cleared like `logout()`. On error local state is
   * left untouched and the `DoketfireError` propagates.
   */
  async confirmEmailChange(token: string): Promise<void> {
    await this.api.post('/api/auth/email-change/confirm', { token })
    this.dispose()
    this.api.clearToken()
  }

  async createApiKey(input: CreateAPIKeyInput): Promise<CreatedAPIKey> {
    return this.api.post<CreatedAPIKey>('/api/auth/keys', input)
  }

  async listApiKeys(): Promise<APIKey[]> {
    return this.api.get<APIKey[]>('/api/auth/keys')
  }

  async revokeApiKey(id: string): Promise<void> {
    await this.api.delete(`/api/auth/keys/${encodeURIComponent(id)}`)
  }

  /** Lists the caller's active refresh sessions (newest first). */
  async listSessions(): Promise<OwnSession[]> {
    return this.api.get<OwnSession[]>('/api/auth/sessions')
  }

  /** Revokes one of the caller's sessions by id. */
  async revokeSession(id: string): Promise<void> {
    await this.api.delete(`/api/auth/sessions/${encodeURIComponent(id)}`)
  }

  /** Revokes every active session of the caller ("sign out everywhere"). */
  async revokeAllSessions(): Promise<{ revoked: number }> {
    return this.api.delete<{ revoked: number }>('/api/auth/sessions')
  }

  async beginOAuth(provider: string): Promise<OAuthStart> {
    return this.api.get<OAuthStart>(`/api/auth/oauth/${encodeURIComponent(provider)}`)
  }

  async completeOAuth(provider: string, code: string, state: string): Promise<LoginResult> {
    const params = new URLSearchParams({ code, state })
    const res = await this.api.get<AuthResponse>(
      `/api/auth/oauth/${encodeURIComponent(provider)}/callback?${params.toString()}`,
    )
    return this.applyAuthResult(res)
  }

  getToken(): string | null {
    return this.api.getToken()
  }

  getRefreshToken(): string | null {
    return this.refreshToken
  }

  /**
   * Stops background token refresh timers without clearing the access token on `api`.
   */
  dispose(): void {
    this.stopSessionTracking()
    this.refreshToken = null
  }

  private applyAuthResult(res: AuthResponse & { principal?: User }): LoginResult {
    const tokens = res.tokens
    const user = res.user ?? res.principal!
    this.api.setToken(tokens.access_token)
    this.startSessionTracking(tokens.refresh_token, tokens.expires_in)
    return { principal: user, user, tokens }
  }

  private startSessionTracking(refreshToken: string, expiresIn: number) {
    this.stopSessionTracking()
    this.refreshToken = refreshToken
    if (!refreshToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      return
    }

    // expiresIn is in seconds; schedule refresh 60s before expiry (or halfway for short TTLs).
    const delayMs =
      expiresIn > 60
        ? (expiresIn - 60) * 1000
        : Math.max(Math.floor(expiresIn * 500), 1000)

    this.refreshTimeout = setTimeout(async () => {
      try {
        await this.refresh(refreshToken)
      } catch {
        this.dispose()
        this.api.clearToken()
      }
    }, delayMs)
    ;(this.refreshTimeout as { unref?: () => void }).unref?.()
  }

  private stopSessionTracking() {
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout)
      this.refreshTimeout = null
    }
  }
}
