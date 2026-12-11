import { describe, expect, test } from 'bun:test'
import {
  AuthManager,
  DoketfireApi,
  DoketfireError,
  QueryBuilder,
  RealTimeClient,
  StorageManager,
  createQuery,
} from '../src/index'

type RecordedCall = {
  url: string
  method: string
  headers: Headers
  body: any
}

function createMockFetch(
  handler: (call: RecordedCall, attempt: number) => Response | Promise<Response>,
) {
  const calls: RecordedCall[] = []
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    const call: RecordedCall = { url, method, headers, body: init?.body }
    calls.push(call)
    return handler(call, calls.length)
  }) as typeof globalThis.fetch
  return { fetchFn, calls }
}

describe('DoketfireApi', () => {
  test('normalizes baseURL, sets Bearer token, and handles HeadersInit', async () => {
    const { fetchFn, calls } = createMockFetch(() => new Response(JSON.stringify({ status: 'ok' }), { status: 200 }))
    const api = new DoketfireApi({ baseURL: 'http://127.0.0.1:8090///', fetch: fetchFn })
    api.setToken('tok-123')

    const res = await api.get('/api/health', {
      headers: new Headers({ 'X-Custom': 'yes' }),
    })

    expect(res).toEqual({ status: 'ok' })
    expect(api.baseUrl).toBe('http://127.0.0.1:8090')
    expect(calls[0].url).toBe('http://127.0.0.1:8090/api/health')
    expect(calls[0].headers.get('Authorization')).toBe('Bearer tok-123')
    expect(calls[0].headers.get('X-Custom')).toBe('yes')
  })

  test('exposes readiness and collection discovery endpoints', async () => {
    const { fetchFn, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/api/ready')) {
        return new Response(JSON.stringify({ status: 'ready' }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          collections: [{ name: 'posts', type: 'base', realtime: true, actions: ['create', 'list'] }],
        }),
        { status: 200 },
      )
    })
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })

    await expect(api.ready()).resolves.toEqual({ status: 'ready' })
    await expect(api.collections()).resolves.toEqual({
      collections: [{ name: 'posts', type: 'base', realtime: true, actions: ['create', 'list'] }],
    })
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(['/api/ready', '/api/collections'])
  })

  test('health reports the panel title and openAPI fetches the document', async () => {
    const { fetchFn, calls } = createMockFetch((call) => {
      if (new URL(call.url).pathname === '/api/health') {
        return new Response(JSON.stringify({ status: 'ok', title: 'Doketfire' }), { status: 200 })
      }
      return new Response(JSON.stringify({ openapi: '3.1.0', paths: {} }), { status: 200 })
    })
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })

    await expect(api.health()).resolves.toEqual({ status: 'ok', title: 'Doketfire' })
    await expect(api.openAPI()).resolves.toEqual({ openapi: '3.1.0', paths: {} })
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/api/health',
      '/api/openapi.json',
    ])
  })

  test('parses Doketfire structured error envelope into DoketfireError', async () => {
    const { fetchFn } = createMockFetch(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'conflict',
              message: 'version mismatch',
              details: { field: 'version' },
              request_id: 'req-01',
            },
          }),
          { status: 409, statusText: 'Conflict' },
        ),
    )
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })

    let caught: unknown
    try {
      await api.patch('/api/collections/posts/records/1', { title: 'x' })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(DoketfireError)
    const err = caught as DoketfireError
    expect(err.status).toBe(409)
    expect(err.code).toBe('conflict')
    expect(err.requestId).toBe('req-01')
    expect(err.details).toEqual({ field: 'version' })
    expect(err.message).toBe('HTTP 409 (conflict): version mismatch')
  })

  test('handles 204 No Content and retries idempotent GET on 503', async () => {
    let attempts = 0
    const { fetchFn } = createMockFetch((call) => {
      attempts += 1
      if (call.method === 'GET' && attempts < 3) {
        return new Response('unavailable', { status: 503, statusText: 'Service Unavailable' })
      }
      if (call.method === 'DELETE') {
        return new Response(null, { status: 204 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', retry: 2, fetch: fetchFn })

    const getRes = await api.get('/api/health')
    expect(getRes).toEqual({ ok: true })
    expect(attempts).toBe(3)

    const delRes = await api.delete('/api/collections/posts/records/1')
    expect(delRes).toBeNull()
  })

  test('enforces timeout even when external AbortSignal is provided', async () => {
    const fetchFn = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'))
        })
      })) as typeof globalThis.fetch

    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', timeout: 20, fetch: fetchFn })
    const external = new AbortController()

    await expect(api.get('/api/health', { signal: external.signal })).rejects.toThrow()
  })

  test('getBlob returns binary content intact', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
    const { fetchFn } = createMockFetch(
      () => new Response(bytes, { status: 200, headers: { 'Content-Type': 'image/png' } }),
    )
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })
    const blob = await api.getBlob('/api/files/f1')
    const out = new Uint8Array(await blob.arrayBuffer())
    expect(Array.from(out)).toEqual(Array.from(bytes))
  })
})

describe('AuthManager', () => {
  test('login, refresh, me, API keys, and logout manage tokens cleanly', async () => {
    const { fetchFn, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/api/auth/login')) {
        return new Response(
          JSON.stringify({
            user: {
              id: 'u1',
              email: 'admin@example.com',
              role: 'admin',
              verified: true,
              created_at: 1000,
              updated_at: 1000,
              version: 1,
            },
            tokens: {
              access_token: 'acc-1',
              refresh_token: 'ref-1',
              token_type: 'Bearer',
              expires_in: 900,
            },
          }),
          { status: 200 },
        )
      }
      if (call.url.endsWith('/api/auth/refresh')) {
        return new Response(
          JSON.stringify({
            access_token: 'acc-2',
            refresh_token: 'ref-2',
            token_type: 'Bearer',
            expires_in: 900,
          }),
          { status: 200 },
        )
      }
      if (call.url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            user: { id: 'u1', email: 'admin@example.com', role: 'admin', verified: true, created_at: 1000, updated_at: 1000, version: 1 },
            key_id: '',
            scopes: null,
            subject: { id: 'u1', role: 'admin', email: 'admin@example.com' },
          }),
          { status: 200 },
        )
      }
      if (call.url.endsWith('/api/auth/keys') && call.method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'k1',
            name: 'ci',
            prefix: 'dk1_abc',
            scopes: ['posts:read'],
            created_at: 1000,
            token: 'dk1_abc.secret',
          }),
          { status: 201 },
        )
      }
      return new Response(null, { status: 204 })
    })

    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })
    const auth = new AuthManager(api)

    const login = await auth.login('admin@example.com', 'pw')
    expect(login.principal.id).toBe('u1')
    expect(login.user.email).toBe('admin@example.com')
    expect(auth.getToken()).toBe('acc-1')
    expect(auth.getRefreshToken()).toBe('ref-1')

    const refreshed = await auth.refresh()
    expect(refreshed.access_token).toBe('acc-2')
    expect(auth.getToken()).toBe('acc-2')
    expect(auth.getRefreshToken()).toBe('ref-2')

    const me = await auth.me()
    expect(me.subject.id).toBe('u1')
    expect(calls.find((c) => c.url.endsWith('/api/auth/me'))?.headers.get('Authorization')).toBe('Bearer acc-2')

    const key = await auth.createApiKey({ name: 'ci', scopes: ['posts:read'] })
    expect(key.token).toBe('dk1_abc.secret')

    await auth.logout()
    expect(auth.getToken()).toBeNull()
    expect(auth.getRefreshToken()).toBeNull()
    const logoutCall = calls.find((call) => call.url.endsWith('/api/auth/logout'))
    expect(JSON.parse(String(logoutCall?.body))).toEqual({ refresh_token: 'ref-2' })
  })

  test('requestEmailChange posts to the email-change request endpoint with the access token attached', async () => {
    const { fetchFn, calls } = createMockFetch(
      () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    )
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })
    api.setToken('acc-1')
    const auth = new AuthManager(api)

    const result = await auth.requestEmailChange('new@example.com')

    expect(result).toBeUndefined()
    expect(calls).toHaveLength(1)
    expect(new URL(calls[0].url).pathname).toBe('/api/auth/email-change/request')
    expect(calls[0].method).toBe('POST')
    expect(JSON.parse(String(calls[0].body))).toEqual({ email: 'new@example.com' })
    expect(calls[0].headers.get('Authorization')).toBe('Bearer acc-1')
    expect(auth.getToken()).toBe('acc-1')
  })

  test('confirmEmailChange clears tokens on success without setToken or session tracking side effects', async () => {
    const { fetchFn, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/api/auth/login')) {
        return new Response(
          JSON.stringify({
            user: {
              id: 'u1',
              email: 'admin@example.com',
              role: 'admin',
              verified: true,
              created_at: 1000,
              updated_at: 1000,
              version: 1,
            },
            tokens: {
              access_token: 'acc-1',
              refresh_token: 'ref-1',
              token_type: 'Bearer',
              expires_in: 900,
            },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })
    const auth = new AuthManager(api)

    let setTokenCalls = 0
    const originalSetToken = api.setToken.bind(api)
    api.setToken = (token: string | null) => {
      setTokenCalls++
      originalSetToken(token)
    }
    const authAny = auth as any
    let startSessionTrackingCalls = 0
    const originalStartSessionTracking = authAny.startSessionTracking.bind(auth)
    authAny.startSessionTracking = (...args: any[]) => {
      startSessionTrackingCalls++
      return originalStartSessionTracking(...args)
    }

    await auth.login('admin@example.com', 'pw')
    expect(auth.getToken()).toBe('acc-1')
    expect(auth.getRefreshToken()).toBe('ref-1')
    // Both spies fire for a normal sign-in; confirm must not trigger either.
    expect(setTokenCalls).toBe(1)
    expect(startSessionTrackingCalls).toBe(1)
    setTokenCalls = 0
    startSessionTrackingCalls = 0

    const result = await auth.confirmEmailChange('change-token')

    expect(result).toBeUndefined()
    const confirmCall = calls.find((call) => call.url.endsWith('/api/auth/email-change/confirm'))!
    expect(new URL(confirmCall.url).pathname).toBe('/api/auth/email-change/confirm')
    expect(confirmCall.method).toBe('POST')
    expect(JSON.parse(String(confirmCall.body))).toEqual({ token: 'change-token' })
    expect(confirmCall.headers.get('Authorization')).toBe('Bearer acc-1')

    expect(auth.getToken()).toBeNull()
    expect(auth.getRefreshToken()).toBeNull()
    expect(setTokenCalls).toBe(0)
    expect(startSessionTrackingCalls).toBe(0)
  })

  test('confirmEmailChange retains tokens and rejects on 401', async () => {
    const { fetchFn, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/api/auth/login')) {
        return new Response(
          JSON.stringify({
            user: {
              id: 'u1',
              email: 'admin@example.com',
              role: 'admin',
              verified: true,
              created_at: 1000,
              updated_at: 1000,
              version: 1,
            },
            tokens: {
              access_token: 'acc-1',
              refresh_token: 'ref-1',
              token_type: 'Bearer',
              expires_in: 900,
            },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          error: {
            code: 'unauthorized',
            message: 'invalid or expired email-change token',
            request_id: 'req-401',
          },
        }),
        { status: 401, statusText: 'Unauthorized' },
      )
    })
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })
    const auth = new AuthManager(api)

    await auth.login('admin@example.com', 'pw')
    expect(auth.getToken()).toBe('acc-1')
    expect(auth.getRefreshToken()).toBe('ref-1')

    let caught: unknown
    try {
      await auth.confirmEmailChange('bad-token')
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(DoketfireError)
    expect((caught as DoketfireError).status).toBe(401)
    expect(auth.getToken()).toBe('acc-1')
    expect(auth.getRefreshToken()).toBe('ref-1')
    expect(calls.some((call) => call.url.endsWith('/api/auth/email-change/confirm'))).toBe(true)
  })

  test('confirmEmailChange propagates 409 DoketfireError details intact and retains tokens', async () => {
    const { fetchFn } = createMockFetch((call) => {
      if (call.url.endsWith('/api/auth/login')) {
        return new Response(
          JSON.stringify({
            user: {
              id: 'u1',
              email: 'admin@example.com',
              role: 'admin',
              verified: true,
              created_at: 1000,
              updated_at: 1000,
              version: 1,
            },
            tokens: {
              access_token: 'acc-1',
              refresh_token: 'ref-1',
              token_type: 'Bearer',
              expires_in: 900,
            },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          error: {
            code: 'conflict',
            message: 'email already in use',
            details: { field: 'email' },
            request_id: 'req-409',
          },
        }),
        { status: 409, statusText: 'Conflict' },
      )
    })
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })
    const auth = new AuthManager(api)

    await auth.login('admin@example.com', 'pw')

    let caught: unknown
    try {
      await auth.confirmEmailChange('change-token')
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(DoketfireError)
    const err = caught as DoketfireError
    expect(err.status).toBe(409)
    expect(err.details).toEqual({ field: 'email' })
    expect(auth.getToken()).toBe('acc-1')
    expect(auth.getRefreshToken()).toBe('ref-1')
  })
})

describe('QueryBuilder', () => {
  test('builds Doketfire filter, sort, limit, cursor, and fields query params', async () => {
    const { fetchFn, calls } = createMockFetch(() =>
      new Response(JSON.stringify({ records: [{ id: 'r1', title: 'Hello', version: 1, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }], next_cursor: 'cur-2' }), {
        status: 200,
      }),
    )
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })

    const page = await createQuery(api, 'posts')
      .where('published', '=', true)
      .where('author.id', '==', 'u1')
      .where('status', 'in', ['open', 'review'])
      .whereNull('deleted_at')
      .order('created_at', 'desc')
      .limit(25)
      .cursor('cur-1')
      .fields(['id', 'title'])
      .get()

    expect(page.records).toHaveLength(1)
    expect(page.next_cursor).toBe('cur-2')

    const url = new URL(calls[0].url)
    expect(url.pathname).toBe('/api/collections/posts/records')
    expect(url.searchParams.get('filter')).toBe(
      'published = true && author.id == "u1" && status in ["open", "review"] && deleted_at is_null',
    )
    expect(url.searchParams.get('sort')).toBe('-created_at')
    expect(url.searchParams.get('limit')).toBe('25')
    expect(url.searchParams.get('cursor')).toBe('cur-1')
    expect(url.searchParams.get('fields')).toBe('id,title')
  })

  test('supports count, aggregate, CRUD with If-Match, and batch', async () => {
    const { fetchFn, calls } = createMockFetch((call) => {
      if (call.url.includes('/records/count')) {
        return new Response(JSON.stringify({ count: 42 }), { status: 200 })
      }
      if (call.url.includes('/records/aggregate')) {
        return new Response(JSON.stringify({ function: 'sum', field: 'score', value: 100, count: 4 }), { status: 200 })
      }
      if (call.url.endsWith('/records/batch')) {
        return new Response(JSON.stringify({ results: [{ method: 'POST', collection: 'posts', status: 201 }] }), { status: 200 })
      }
      if (call.method === 'DELETE') {
        return new Response(null, { status: 204 })
      }
      return new Response(JSON.stringify({ id: 'p1', version: 2 }), { status: 200 })
    })
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })
    const qb = new QueryBuilder(api, 'posts')

    expect(await qb.where('published', '=', true).count()).toBe(42)
    expect(await qb.aggregate('sum', 'score')).toEqual({ function: 'sum', field: 'score', value: 100, count: 4 })

    await qb.update('p1', { title: 'Updated' }, 1)
    const patchCall = calls.find((c) => c.method === 'PATCH')!
    expect(patchCall.headers.get('If-Match')).toBe('"1"')

    await qb.delete('p1', 2)
    const delCall = calls.find((c) => c.method === 'DELETE')!
    expect(delCall.headers.get('If-Match')).toBe('"2"')

    const batchRes = await qb.batch([{ method: 'POST', record: { title: 'A' } }])
    expect(batchRes.results).toHaveLength(1)
  })

  test('rejects invalid field paths and empty in-lists', () => {
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090' })
    expect(() => createQuery(api, 'posts').where('bad field!', '=', 1)).toThrow()
    expect(() => createQuery(api, 'posts').where('status', 'in', [])).toThrow()
  })
})

describe('RealTimeClient', () => {
  test('performs connect handshake, subscribes via POST, dispatches change/gap events, and resumes with lastEventId', async () => {
    const sockets: MockEventSource[] = []

    class MockEventSource {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSED = 2
      readyState = 1
      url: string
      onerror: ((ev: Event) => void) | null = null
      private listeners = new Map<string, Set<(ev: MessageEvent) => void>>()

      constructor(url: string) {
        this.url = url
        sockets.push(this)
      }

      addEventListener(type: string, cb: (ev: MessageEvent) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set())
        this.listeners.get(type)!.add(cb)
      }

      emit(type: string, data: unknown, lastEventId = '') {
        const ev = { data: JSON.stringify(data), lastEventId } as MessageEvent
        this.listeners.get(type)?.forEach((cb) => cb(ev))
      }

      close() {
        this.readyState = 2
      }
    }

    const { fetchFn, calls } = createMockFetch(() => new Response(null, { status: 204 }))
    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })
    api.setToken('jwt-token')

    const gaps: any[] = []
    const rt = new RealTimeClient(api, {
      EventSource: MockEventSource as unknown as typeof EventSource,
      onGap: (g) => gaps.push(g),
      reconnectDelayMs: 5,
    })

    const received: any[] = []
    const unsub = rt.subscribe('posts', (ev) => received.push(ev))

    expect(sockets).toHaveLength(1)
    expect(sockets[0].url).toBe('http://localhost:8090/api/realtime')

    sockets[0].emit('connect', { client_id: 'cid-1' })
    await Promise.resolve()

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://localhost:8090/api/realtime/subscriptions')
    expect(calls[0].headers.get('Authorization')).toBe('Bearer jwt-token')
    expect(JSON.parse(String(calls[0].body))).toEqual({
      client_id: 'cid-1',
      subscriptions: ['posts'],
    })

    sockets[0].emit(
      'change',
      {
        seq: 7,
        collection: 'posts',
        id: 'rec-1',
        action: 'create',
        record: { id: 'rec-1', title: 'Live' },
        created_at: 1234,
      },
      '7',
    )
    expect(received).toHaveLength(1)
    expect(received[0].action).toBe('create')
    expect(received[0].event).toBe('create')
    expect(rt.getLastEventId()).toBe('7')

    sockets[0].emit('gap', { last_event_id: 2, earliest_available: 5 })
    expect(gaps).toEqual([{ last_event_id: 2, earliest_available: 5 }])

    // Simulate connection drop -> CLOSED triggers reconnect with ?lastEventId=7
    sockets[0].readyState = MockEventSource.CLOSED
    sockets[0].onerror?.(new Event('error'))
    await new Promise((r) => setTimeout(r, 20))

    expect(sockets).toHaveLength(2)
    expect(sockets[1].url).toBe('http://localhost:8090/api/realtime?lastEventId=7')

    unsub()
    expect(sockets[1].readyState).toBe(MockEventSource.CLOSED)
  })
})

describe('StorageManager', () => {
  test('uploads FormData to encoded endpoint, lists, downloads Blob, and deletes', async () => {
    const payload = new Uint8Array([1, 2, 3, 4])
    const { fetchFn, calls } = createMockFetch((call) => {
      if (call.method === 'POST') {
        return new Response(JSON.stringify({ id: 'file-1', original_name: 'a.bin', size: 4 }), { status: 201 })
      }
      if (call.method === 'GET' && call.url.endsWith('/files')) {
        return new Response(JSON.stringify({ files: [{ id: 'file-1' }] }), { status: 200 })
      }
      if (call.method === 'GET' && call.url.includes('/api/files/')) {
        return new Response(payload, { status: 200 })
      }
      return new Response(null, { status: 204 })
    })

    const api = new DoketfireApi({ baseURL: 'http://localhost:8090', fetch: fetchFn })
    const storage = new StorageManager(api)

    const uploaded = await storage.upload('posts', 'rec 1', new Blob([payload]), {
      bucket: 'media',
      filename: 'a.bin',
    })
    expect(uploaded.id).toBe('file-1')
    expect(calls[0].url).toBe('http://localhost:8090/api/collections/posts/records/rec%201/files')
    expect(calls[0].body).toBeInstanceOf(FormData)

    const listed = await storage.list('posts', 'rec 1')
    expect(listed).toHaveLength(1)

    const downloaded = await storage.download('file-1')
    expect(Array.from(new Uint8Array(await downloaded.arrayBuffer()))).toEqual([1, 2, 3, 4])

    expect(storage.fileUrl('file/1')).toBe('http://localhost:8090/api/files/file%2F1')

    await storage.delete('file-1')
    expect(calls[calls.length - 1].method).toBe('DELETE')
  })
})
