import { DoketfireApi } from './api'
import type { DoketfireRecord, RecordData } from '../types/record'

export interface RealTimeEvent<T extends RecordData = RecordData> {
  seq: number
  collection: string
  id: string
  action: 'create' | 'update' | 'delete'
  /** Backwards-compatible alias for `action`. */
  event: 'create' | 'update' | 'delete'
  record?: DoketfireRecord<T>
  old?: DoketfireRecord<T>
  created_at: number
}

export interface GapEvent {
  last_event_id: number
  earliest_available: number
}

export interface RealTimeClientOptions {
  EventSource?: typeof globalThis.EventSource
  onConnect?: (clientId: string) => void
  onGap?: (gap: GapEvent) => void
  onError?: (error: unknown) => void
  reconnectDelayMs?: number
  maxReconnectDelayMs?: number
}

/**
 * Typed subscription: a collection or a single document, optionally narrowed
 * by a Doketfire filter expression (`filter=published = true`). The filter
 * is evaluated server-side against the record fields the caller may read.
 */
export interface RealtimeSubscription {
  collection: string
  id?: string
  filter?: string
}

function buildTopic(topic: string | RealtimeSubscription): string {
  if (typeof topic === 'string') {
    return topic.trim()
  }
  let wire = topic.id ? `${topic.collection}/${topic.id}` : topic.collection
  if (topic.filter && topic.filter.trim() !== '') {
    wire += `?${new URLSearchParams({ filter: topic.filter }).toString()}`
  }
  return wire
}

type EventHandler = (event: RealTimeEvent<any>) => void

/**
 * SSE client implementing Doketfire's two-step realtime protocol:
 * 1. Connect to `GET /api/realtime` to receive `event: connect` (`{ client_id }`).
 * 2. Subscribe via authenticated `POST /api/realtime/subscriptions`.
 * 3. Receive `event: change` and `event: gap` frames with `lastEventId` resume.
 */
export class RealTimeClient {
  private api: DoketfireApi
  private options: RealTimeClientOptions
  private eventSource: EventSource | null = null
  private clientId: string | null = null
  private lastEventId: string | null = null
  private handlers: Map<string, Set<EventHandler>> = new Map()
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private closed = false

  constructor(api: DoketfireApi, options: RealTimeClientOptions = {}) {
    this.api = api
    this.options = options
  }

  /**
   * Subscribes to a collection (`"posts"`), a single document
   * (`"posts/<id>"`), a raw topic with query (`"posts?filter=published = true"`),
   * or a typed {@link RealtimeSubscription}. Returns an unsubscribe function.
   */
  subscribe<T extends RecordData = RecordData>(
    topic: string | RealtimeSubscription,
    handler: (event: RealTimeEvent<T>) => void,
  ): () => void {
    const cleanTopic = buildTopic(topic)
    if (!cleanTopic) {
      throw new Error('Realtime topic cannot be empty')
    }

    this.closed = false
    let set = this.handlers.get(cleanTopic)
    const isNewTopic = !set
    if (!set) {
      set = new Set()
      this.handlers.set(cleanTopic, set)
    }
    set.add(handler as EventHandler)

    if (!this.eventSource && !this.reconnectTimer) {
      this.connect()
    } else if (isNewTopic && this.clientId) {
      void this.syncSubscriptions().catch((err) => this.options.onError?.(err))
    }

    return () => {
      const current = this.handlers.get(cleanTopic)
      if (!current) return
      current.delete(handler as EventHandler)
      if (current.size === 0) {
        this.handlers.delete(cleanTopic)
        if (this.handlers.size === 0) {
          this.close()
        } else if (this.clientId) {
          void this.syncSubscriptions().catch((err) => this.options.onError?.(err))
        }
      }
    }
  }

  /**
   * Sends the current active subscriptions to the server for this SSE client.
   */
  async syncSubscriptions(): Promise<void> {
    if (!this.clientId) return
    const subscriptions = Array.from(this.handlers.keys())
    await this.api.post('/api/realtime/subscriptions', {
      client_id: this.clientId,
      subscriptions,
    })
  }

  getClientId(): string | null {
    return this.clientId
  }

  getLastEventId(): string | null {
    return this.lastEventId
  }

  private connect() {
    const EventSourceCtor = this.options.EventSource ?? globalThis.EventSource
    if (typeof EventSourceCtor !== 'function') {
      throw new Error('EventSource is not available; pass options.EventSource')
    }

    const qs = this.lastEventId ? `?lastEventId=${encodeURIComponent(this.lastEventId)}` : ''
    const url = `${this.api.baseUrl}/api/realtime${qs}`
    const es = new EventSourceCtor(url)
    this.eventSource = es

    es.addEventListener('connect', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as { client_id?: string }
        if (!data.client_id) return
        this.clientId = data.client_id
        this.reconnectAttempt = 0
        this.options.onConnect?.(data.client_id)
        if (this.handlers.size > 0) {
          void this.syncSubscriptions().catch((err) => this.options.onError?.(err))
        }
      } catch (err) {
        this.options.onError?.(err)
      }
    })

    es.addEventListener('change', (e: MessageEvent) => {
      try {
        const parsed = JSON.parse(e.data) as Omit<RealTimeEvent, 'event'>
        if (e.lastEventId) {
          this.lastEventId = e.lastEventId
        } else if (parsed.seq !== undefined) {
          this.lastEventId = String(parsed.seq)
        }
        const event: RealTimeEvent = {
          ...parsed,
          event: parsed.action,
        }
        this.dispatch(event)
      } catch (err) {
        this.options.onError?.(err)
      }
    })

    es.addEventListener('gap', (e: MessageEvent) => {
      try {
        const gap = JSON.parse(e.data) as GapEvent
        this.options.onGap?.(gap)
      } catch (err) {
        this.options.onError?.(err)
      }
    })

    es.onerror = (err) => {
      this.options.onError?.(err)
      if (this.closed) return
      // EventSource retries automatically while CONNECTING; recreate only when CLOSED.
      if (es.readyState === EventSourceCtor.CLOSED) {
        this.scheduleReconnect()
      }
    }
  }

  private dispatch(event: RealTimeEvent) {
    // Topics may carry a ?filter= suffix; routing keys on the base topic
    // (collection or collection/id) while the server applies the filter.
    for (const [topic, handlers] of this.handlers) {
      const base = topic.split('?')[0]
      if (base === event.collection || (event.id !== '' && base === `${event.collection}/${event.id}`)) {
        handlers.forEach((h) => h(event))
      }
    }
  }

  private scheduleReconnect() {
    this.eventSource?.close()
    this.eventSource = null
    this.clientId = null
    if (this.closed || this.handlers.size === 0 || this.reconnectTimer) {
      return
    }
    const baseDelay = this.options.reconnectDelayMs ?? 1000
    const maxDelay = this.options.maxReconnectDelayMs ?? 15000
    const delayMs = Math.min(maxDelay, baseDelay * 2 ** Math.min(this.reconnectAttempt, 4))
    this.reconnectAttempt += 1

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.closed && this.handlers.size > 0) {
        this.connect()
      }
    }, delayMs)
    ;(this.reconnectTimer as { unref?: () => void }).unref?.()
  }

  close() {
    this.closed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.eventSource?.close()
    this.eventSource = null
    this.clientId = null
    this.handlers.clear()
  }
}
