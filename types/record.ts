export type RecordData = Record<string, any>
export type RecordCreateData = Record<string, any>

/**
 * System fields managed by Doketfire on every collection record.
 */
export interface RecordBase {
  id: string
  created_at: string
  updated_at: string
  version: number
}

/**
 * Typed collection record combining system fields and user fields.
 * When a query uses `expand`, related records appear under `expand` keyed by
 * relation field (nested expands nest further `expand` objects).
 */
export type DoketfireRecord<T extends RecordData = RecordData> = RecordBase & T & {
  expand?: Record<string, DoketfireRecord<RecordData>>
}

/** Backwards-compatible alias for a fetched record. */
export type RecordGet<T extends RecordData = RecordData> = DoketfireRecord<T>

/** Backwards-compatible alias for a created record. */
export type RecordCreate<T extends RecordCreateData = RecordCreateData> = DoketfireRecord<T>

/**
 * Paginated list response returned by `GET /api/collections/{name}/records`.
 */
export interface ListPage<T extends RecordData = RecordData> {
  records: DoketfireRecord<T>[]
  next_cursor?: string
}

/**
 * Response returned by `GET /api/collections/{name}/records/count`.
 */
export interface CountResponse {
  count: number
}

export type AggregateFunction = 'count' | 'sum' | 'avg' | 'min' | 'max'

/**
 * Response returned by `GET /api/collections/{name}/records/aggregate`.
 */
export interface AggregateResponse {
  function: string
  field?: string
  value: number | null
  count: number
}

/**
 * Single operation inside a transactional batch request.
 */
export interface BatchOperation<T extends RecordData = RecordData> {
  method: 'POST' | 'PATCH' | 'DELETE'
  collection?: string
  id?: string
  record?: T
  version?: number
}

/**
 * Outcome of one operation inside a batch response.
 */
export interface BatchResult<T extends RecordData = RecordData> {
  method: string
  collection: string
  id?: string
  status: number
  record?: DoketfireRecord<T>
}

export interface BatchResponse<T extends RecordData = RecordData> {
  results: BatchResult<T>[]
}

/**
 * Metadata of a stored file returned by the files API.
 */
export interface FileMetadata {
  id: string
  collection: string
  record_id: string
  bucket: string
  name: string
  original_name: string
  size: number
  content_type: string
  checksum: string
  uploaded_by?: string
  created_at: number
}

/**
 * Structured error envelope emitted by the Doketfire API.
 */
export interface ApiErrorPayload {
  code: string
  message: string
  details?: Record<string, any>
  request_id?: string
}
