const ALLOWED_CLIENT_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
export const MAX_CLIENT_LOGO_BYTES = 256 * 1024 // 256 KB
export const MAX_CLIENT_LOGO_DIMENSION = 4096

export type ClientLogoReadErrorCode =
  | 'fileType'
  | 'fileSize'
  | 'fileDecode'
  | 'fileDimensions'
  | 'aborted'

export type ReadBrandLogoResult = {
  dataUrl: string
  bytes: number
  mimeType: string
  width: number
  height: number
}

export class ClientLogoReadError extends Error {
  readonly code: ClientLogoReadErrorCode

  constructor(code: ClientLogoReadErrorCode) {
    super(code)
    this.name = 'ClientLogoReadError'
    this.code = code
  }
}

export function readBrandLogo(
  file: File,
  signal?: AbortSignal,
): Promise<ReadBrandLogoResult> {
  if (signal?.aborted) {
    return Promise.reject(new ClientLogoReadError('aborted'))
  }
  if (!ALLOWED_CLIENT_MIME_TYPES.has(file.type)) {
    return Promise.reject(new ClientLogoReadError('fileType'))
  }
  if (file.size === 0 || file.size > MAX_CLIENT_LOGO_BYTES) {
    return Promise.reject(new ClientLogoReadError('fileSize'))
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    let settled = false

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort)
      }
    }

    const fail = (code: ClientLogoReadErrorCode) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new ClientLogoReadError(code))
    }

    const onAbort = () => {
      try {
        if (reader.readyState === FileReader.LOADING) {
          reader.abort()
        }
      } catch {
        // Ignore reader abort errors
      }
      fail('aborted')
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    reader.onerror = () => fail('fileDecode')
    reader.onabort = () => fail('aborted')
    reader.onload = () => {
      if (settled) return
      if (typeof reader.result !== 'string') {
        fail('fileDecode')
        return
      }
      const dataUrl = reader.result
      const image = new Image()
      image.onerror = () => fail('fileDecode')
      image.onload = () => {
        if (settled) return
        if (
          !image.naturalWidth
          || !image.naturalHeight
          || image.naturalWidth > MAX_CLIENT_LOGO_DIMENSION
          || image.naturalHeight > MAX_CLIENT_LOGO_DIMENSION
        ) {
          fail('fileDimensions')
          return
        }
        settled = true
        cleanup()
        resolve({
          dataUrl,
          bytes: file.size,
          mimeType: file.type,
          width: image.naturalWidth,
          height: image.naturalHeight,
        })
      }
      image.src = dataUrl
    }

    reader.readAsDataURL(file)
  })
}
