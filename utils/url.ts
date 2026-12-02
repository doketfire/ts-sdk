export const buildQueryString = (params: Map<string, string>): string => {
  const searchParams = new URLSearchParams()
  for (const [key, value] of params) {
    searchParams.append(key, value)
  }
  return searchParams.toString()
}

export const apiUrl = (base: string, path: string): string => {
  const cleanBase = base.replace(/\/+$/, '')
  const cleanPath = path.replace(/^\/+/, '')
  return cleanPath ? `${cleanBase}/${cleanPath}` : cleanBase
}
