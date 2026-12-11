import { DoketfireApi } from './api'
import type {
  AggregateFunction,
  AggregateResponse,
  BatchOperation,
  BatchResponse,
  CountResponse,
  DoketfireRecord,
  ListPage,
  RecordCreateData,
  RecordData,
} from '../types/record'

export type FilterOperator =
  | '='
  | '=='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | '~'
  | 'in'
  | 'contains'
  | 'starts_with'
  | 'is_null'

const VALID_FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/

function assertValidField(field: string): string {
  if (!VALID_FIELD_PATH.test(field)) {
    throw new Error(`Invalid field path: "${field}"`)
  }
  return field
}

function formatLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null'
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false'
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid numeric filter value: ${value}`)
    }
    return String(value)
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString())
  }
  if (typeof value === 'string') {
    return JSON.stringify(value)
  }
  throw new Error(`Unsupported filter value type: ${typeof value}`)
}

function formatCondition(field: string, operator: FilterOperator | string, value?: unknown): string {
  const safeField = assertValidField(field)
  const op = operator.trim().toLowerCase()

  if (op === 'is_null') {
    return `${safeField} is_null`
  }

  if (op === 'in') {
    if (!Array.isArray(value) || value.length === 0) {
      throw new Error('Filter operator "in" requires a non-empty array')
    }
    const items = value.map(formatLiteral).join(', ')
    return `${safeField} in [${items}]`
  }

  const normalizedOp =
    op === '==' || op === '=' || op === '!=' || op === '>' || op === '>=' || op === '<' || op === '<=' || op === '~' || op === 'contains' || op === 'starts_with'
      ? op
      : null
  if (!normalizedOp) {
    throw new Error(`Unsupported filter operator: "${operator}"`)
  }

  return `${safeField} ${normalizedOp} ${formatLiteral(value)}`
}

function versionHeaders(version?: number): RequestInit | undefined {
  if (version === undefined) {
    return undefined
  }
  return { headers: { 'If-Match': `"${version}"` } }
}

/**
 * Fluent query and CRUD builder for a Doketfire collection.
 */
export class QueryBuilder<T extends RecordData = RecordData> {
  private api: DoketfireApi
  private collection: string
  private filterExpr: string | null = null
  private sortParam: string | null = null
  private limitParam: number | null = null
  private cursorParam: string | null = null
  private fieldsParam: string | null = null
  private expandParam: string | null = null

  constructor(api: DoketfireApi, collection: string) {
    this.api = api
    this.collection = collection
  }

  private basePath(): string {
    return `/api/collections/${encodeURIComponent(this.collection)}/records`
  }

  /**
   * Appends an AND condition using Doketfire's filter syntax.
   */
  where(field: string, operator: FilterOperator | string, value?: unknown): this {
    return this.andFilter(formatCondition(field, operator, value))
  }

  /**
   * Appends an `is_null` condition (`field is_null`).
   */
  whereNull(field: string): this {
    return this.where(field, 'is_null')
  }

  /**
   * Appends an OR condition onto the current filter expression.
   */
  orWhere(field: string, operator: FilterOperator | string, value?: unknown): this {
    const cond = formatCondition(field, operator, value)
    this.filterExpr = this.filterExpr ? `(${this.filterExpr}) || (${cond})` : cond
    return this
  }

  /**
   * Appends a raw Doketfire filter expression (combined with `&&` if one already exists).
   */
  filter(expression: string): this {
    const trimmed = expression.trim()
    if (!trimmed) return this
    return this.andFilter(`(${trimmed})`)
  }

  private andFilter(clause: string): this {
    this.filterExpr = this.filterExpr ? `${this.filterExpr} && ${clause}` : clause
    return this
  }

  /**
   * Sets the sort field and direction (`sort=field` or `sort=-field`).
   */
  order(field: string, direction: 'asc' | 'desc' = 'desc'): this {
    const clean = assertValidField(field.replace(/^[+-]/, ''))
    this.sortParam = direction === 'desc' ? `-${clean}` : clean
    return this
  }

  limit(n: number): this {
    this.limitParam = n
    return this
  }

  /**
   * Sets the opaque cursor returned by a previous page's `next_cursor`.
   */
  cursor(cursor: string): this {
    this.cursorParam = cursor
    return this
  }

  /**
   * Projects a subset of top-level fields (`fields=id,title`).
   */
  fields(fields: string | string[]): this {
    this.fieldsParam = Array.isArray(fields) ? fields.join(',') : fields
    return this
  }

  /**
   * Expands relation fields (`expand=author_id,post_id.author_id`). Related
   * records are returned under each record's `expand` object, subject to the
   * target collection's read rules.
   */
  expand(paths: string | string[]): this {
    this.expandParam = Array.isArray(paths) ? paths.join(',') : paths
    return this
  }

  private buildListParams(overrideLimit?: number): URLSearchParams {
    const params = new URLSearchParams()
    if (this.filterExpr) params.set('filter', this.filterExpr)
    if (this.sortParam) params.set('sort', this.sortParam)
    const effectiveLimit = overrideLimit ?? this.limitParam
    if (effectiveLimit !== null) params.set('limit', String(effectiveLimit))
    if (this.cursorParam) params.set('cursor', this.cursorParam)
    if (this.fieldsParam) params.set('fields', this.fieldsParam)
    if (this.expandParam) params.set('expand', this.expandParam)
    return params
  }

  async get(): Promise<ListPage<T>> {
    const qs = this.buildListParams().toString()
    const path = qs ? `${this.basePath()}?${qs}` : this.basePath()
    return this.api.get<ListPage<T>>(path)
  }

  async first(): Promise<DoketfireRecord<T> | null> {
    const qs = this.buildListParams(1).toString()
    const page = await this.api.get<ListPage<T>>(`${this.basePath()}?${qs}`)
    return page.records[0] ?? null
  }

  async count(): Promise<number> {
    const params = new URLSearchParams()
    if (this.filterExpr) params.set('filter', this.filterExpr)
    const qs = params.toString()
    const path = qs ? `${this.basePath()}/count?${qs}` : `${this.basePath()}/count`
    const res = await this.api.get<CountResponse>(path)
    return res.count
  }

  async aggregate(fn: AggregateFunction = 'count', field?: string): Promise<AggregateResponse> {
    const params = new URLSearchParams()
    params.set('function', fn)
    if (field) params.set('field', assertValidField(field))
    if (this.filterExpr) params.set('filter', this.filterExpr)
    return this.api.get<AggregateResponse>(`${this.basePath()}/aggregate?${params.toString()}`)
  }

  async getOne(
    id: string,
    fields?: string | string[],
    expand?: string | string[],
  ): Promise<DoketfireRecord<T>> {
    const params = new URLSearchParams()
    const proj = fields ? (Array.isArray(fields) ? fields.join(',') : fields) : this.fieldsParam
    if (proj) params.set('fields', proj)
    const exp = expand ? (Array.isArray(expand) ? expand.join(',') : expand) : this.expandParam
    if (exp) params.set('expand', exp)
    const qs = params.toString()
    const path = `${this.basePath()}/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`
    return this.api.get<DoketfireRecord<T>>(path)
  }

  async create(data: Partial<T> | RecordCreateData): Promise<DoketfireRecord<T>> {
    return this.api.post<DoketfireRecord<T>>(this.basePath(), data)
  }

  async update(
    id: string,
    data: Partial<T> | RecordData,
    version?: number,
  ): Promise<DoketfireRecord<T>> {
    return this.api.patch<DoketfireRecord<T>>(
      `${this.basePath()}/${encodeURIComponent(id)}`,
      data,
      versionHeaders(version),
    )
  }

  async delete(id: string, version?: number): Promise<void> {
    await this.api.delete(
      `${this.basePath()}/${encodeURIComponent(id)}`,
      versionHeaders(version),
    )
  }

  async batch(operations: BatchOperation<T>[]): Promise<BatchResponse<T>> {
    return this.api.post<BatchResponse<T>>(`${this.basePath()}/batch`, { operations })
  }
}

export function createQuery<T extends RecordData = RecordData>(
  api: DoketfireApi,
  collection: string,
): QueryBuilder<T> {
  return new QueryBuilder<T>(api, collection)
}
