import { DoketfireApi } from './api'
import type { FileMetadata } from '../types/record'

export interface UploadOptions {
  bucket?: string
  filename?: string
}

/**
 * File storage helper for Doketfire's record-scoped file API.
 */
export class StorageManager {
  private api: DoketfireApi

  constructor(api: DoketfireApi) {
    this.api = api
  }

  async upload(
    collection: string,
    recordId: string,
    file: File | Blob,
    bucketOrOptions?: string | UploadOptions,
  ): Promise<FileMetadata> {
    const opts: UploadOptions =
      typeof bucketOrOptions === 'string' ? { bucket: bucketOrOptions } : (bucketOrOptions ?? {})

    const formData = new FormData()
    if (opts.filename) {
      formData.append('file', file, opts.filename)
    } else {
      formData.append('file', file)
    }
    if (opts.bucket) {
      formData.append('bucket', opts.bucket)
    }

    return this.api.post<FileMetadata>(
      `/api/collections/${encodeURIComponent(collection)}/records/${encodeURIComponent(recordId)}/files`,
      formData,
    )
  }

  async list(collection: string, recordId: string): Promise<FileMetadata[]> {
    const res = await this.api.get<{ files: FileMetadata[] }>(
      `/api/collections/${encodeURIComponent(collection)}/records/${encodeURIComponent(recordId)}/files`,
    )
    return res.files ?? []
  }

  async download(fileId: string): Promise<Blob> {
    return this.api.getBlob(`/api/files/${encodeURIComponent(fileId)}`)
  }

  async downloadResponse(fileId: string): Promise<Response> {
    return this.api.rawRequest('GET', `/api/files/${encodeURIComponent(fileId)}`)
  }

  fileUrl(fileId: string): string {
    return `${this.api.baseUrl}/api/files/${encodeURIComponent(fileId)}`
  }

  async delete(fileId: string): Promise<void> {
    await this.api.delete(`/api/files/${encodeURIComponent(fileId)}`)
  }
}
