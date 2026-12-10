import type { ApiErrorPayload } from '../types/record'
import { apiUrl } from '../utils/url'

export interface ApiConfig {
  baseURL: string
  timeout?: number
  retry?: number
  headers?: HeadersInit
  fetch?: typeof globalThis.fetch
}

export interface DoketfireReadyResponse {
  status: string
}

export interface CollectionSummary {
  name: string
  type: string
  realtime: boolean
  actions?: string[]
}

export interface CollectionsResponse {
  collections: CollectionSummary[]
}

/**
 * Error thrown by `DoketfireApi` when a request fails with a non-2xx status.
 */
export class DoketfireError extends Error {
  readonly status: number
  readonly code?: string
  readonly details?: Record<string, any>
  readonly requestId?: string
  readonly body: any

  constructor(status: number, statusText: string, body: any, rawText: string) {
    const payload = extractErrorPayload(body)
    const msg = payload
      ? `HTTP ${status} (${payload.code}): ${payload.message}`
      : `HTTP ${status} ${statusText}${rawText ? `: ${rawText}` : ''}`
    super(msg)
    this.name = 'DoketfireError'
    this.status = status
    this.code = payload?.code
    this.details = payload?.details
    this.requestId = payload?.request_id
    this.body = body
  }
}

function extractErrorPayload(body: any): ApiErrorPayload | null {
  if (body && typeof body === 'object' && body.error && typeof body.error === 'object') {
    const err = body.error
    if (typeof err.code === 'string' && typeof err.message === 'string') {
      return err as ApiErrorPayload
    }
  }
  return null
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504])
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Low-level HTTP client for Doketfire's REST API.
 */
export class DoketfireApi {
  private baseURL: string
  private token: string | null = null
  private timeout: number
  private retry: number
  private defaultHeaders?: HeadersInit
  private fetchImpl: typeof globalThis.fetch

  constructor(config: ApiConfig) {
    this.baseURL = config.baseURL.replace(/\/+$/, '')
    this.timeout = config.timeout ?? 30000
    this.retry = Math.max(0, Math.floor(config.retry ?? 0))
    this.defaultHeaders = config.headers
    this.fetchImpl = config.fetch ?? globalThis.fetch.bind(globalThis)
  }

  get baseUrl(): string {
    return this.baseURL
  }

  setToken(token: string | null) {
    this.token = token
  }

  getToken(): string | null {
    return this.token
  }

  clearToken() {
    this.token = null
  }

  /**
   * Resolves a relative API path against `baseURL`.
   */
  buildUrl(path: string): string {
    if (path.startsWith('http://') || path.startsWith('https://')) {
      return path
    }
    return apiUrl(this.baseURL, path)
  }

  private buildHeaders(init?: RequestInit, isForm = false, hasBody = false): Headers {
    const headers = new Headers(this.defaultHeaders)
    if (init?.headers) {
      const override = new Headers(init.headers)
      override.forEach((value, key) => headers.set(key, value))
    }
    if (this.token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${this.token}`)
    }
    if (!isForm && hasBody && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }
    return headers
  }

  async health(init?: RequestInit): Promise<{ status: string; title?: string }> {
    return this.get('/api/health', init)
  }

  /** Fetches the generated OpenAPI 3.1 document for this server's schema. */
  async openAPI(init?: RequestInit): Promise<Record<string, any>> {
    return this.get('/api/openapi.json', init)
  }

  async ready(init?: RequestInit): Promise<DoketfireReadyResponse> {
    return this.get('/api/ready', init)
  }

  async collections(init?: RequestInit): Promise<CollectionsResponse> {
    return this.get('/api/collections', init)
  }

  async get<T = any>(path: string, init?: RequestInit): Promise<T> {
    return this.request<T>('GET', path, undefined, init)
  }

  async post<T = any>(path: string, body?: any, init?: RequestInit): Promise<T> {
    return this.request<T>('POST', path, body, init)
  }

  async put<T = any>(path: string, body?: any, init?: RequestInit): Promise<T> {
    return this.request<T>('PUT', path, body, init)
  }

  async patch<T = any>(path: string, body?: any, init?: RequestInit): Promise<T> {
    return this.request<T>('PATCH', path, body, init)
  }

  async delete<T = any>(path: string, init?: RequestInit): Promise<T> {
    return this.request<T>('DELETE', path, undefined, init)
  }

  /**
   * Fetches a binary response as a `Blob` (used for file downloads).
   */
  async getBlob(path: string, init?: RequestInit): Promise<Blob> {
    const res = await this.rawRequest('GET', path, undefined, init)
    return res.blob()
  }

  /**
   * Executes an HTTP request and returns the raw `Response` after checking `res.ok`.
   */
  async rawRequest(method: string, path: string, body?: any, init?: RequestInit): Promise<Response> {
    const url = this.buildUrl(path)
    const isForm = typeof FormData !== 'undefined' && body instanceof FormData
    const hasBody = body !== undefined
    const headers = this.buildHeaders(init, isForm, hasBody)
    const upperMethod = method.toUpperCase()
    const maxAttempts = IDEMPOTENT_METHODS.has(upperMethod) ? 1 + this.retry : 1

    const serializedBody = !hasBody
      ? undefined
      : isForm || typeof body === 'string' || body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
        ? (body as BodyInit)
        : JSON.stringify(body)

    let lastError: unknown
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await delay(Math.min(200 * 2 ** (attempt - 1), 2000), init?.signal)
      }

      const { signal, cleanup } = combineSignals(this.timeout, init?.signal)
      try {
        const res = await this.fetchImpl(url, {
          ...init,
          method: upperMethod,
          headers,
          body: serializedBody,
          signal,
        })
        if (!res.ok) {
          const text = await res.text()
          const data = text ? safeJson(text) : null
          const err = new DoketfireError(res.status, res.statusText, data, text)
          if (attempt + 1 < maxAttempts && RETRYABLE_STATUSES.has(res.status)) {
            lastError = err
            continue
          }
          throw err
        }
        return res
      } catch (err) {
        if (err instanceof DoketfireError) {
          throw err
        }
        if (init?.signal?.aborted) {
          throw err
        }
        lastError = err
        if (attempt + 1 >= maxAttempts) {
          throw err
        }
      } finally {
        cleanup()
      }
    }
    throw lastError
  }

  private async request<T = any>(method: string, path: string, body?: any, init?: RequestInit): Promise<T> {
    const res = await this.rawRequest(method, path, body, init)
    if (res.status === 204) {
      return null as T
    }
    const text = await res.text()
    return (text ? safeJson(text) : null) as T
  }
}

function combineSignals(
  timeoutMs: number,
  external?: AbortSignal | null,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
  if (!hasTimeout && !external) {
    return { signal: undefined, cleanup: () => {} }
  }
  if (!hasTimeout && external) {
    return { signal: external, cleanup: () => {} }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs)
  const onExternalAbort = () => controller.abort(external?.reason)

  if (external) {
    if (external.aborted) {
      clearTimeout(timer)
      controller.abort(external.reason)
      return { signal: controller.signal, cleanup: () => {} }
    }
    external.addEventListener('abort', onExternalAbort, { once: true })
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onExternalAbort)
    },
  }
}

function delay(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export { DoketfireApi as default }
