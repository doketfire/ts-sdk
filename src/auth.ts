import { DoketfireApi } from './api'
import type {
  APIKey,
  AuthResponse,
  AuthTokens,
  CreateAPIKeyInput,
  CreatedAPIKey,
  LoginResult,
  MeResponse,
  OAuthStart,
  User,
} from '../types/principal'

export type {
  APIKey,
  AuthResponse,
  AuthTokens,
  CreateAPIKeyInput,
  CreatedAPIKey,
  LoginResult,
  MeResponse,
  OAuthStart,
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

  async logout(): Promise<void> {
    if (this.api.getToken()) {
      try {
        await this.api.post('/api/auth/logout', {})
      } catch {
        // logout endpoint is optional in core; clear local session regardless
      }
    }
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
