import { createHash } from 'node:crypto'
import { inspectRasterImage } from '@open-mercato/core/helpers/rasterImage'
import type { BrandingLogoMimeType } from '../data/entities'

export const ALLOWED_LOGO_MIME_TYPES: readonly BrandingLogoMimeType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const

export const MAX_LOGO_DECODED_BYTES = 256 * 1024 // 256 KB
export const MAX_LOGO_DIMENSION = 4096
export const MAX_LOGO_DATA_URL_CHARS = 350_000

const LOGO_DATA_URL_REGEX = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/
const PNG_END_CHUNK = Buffer.from('0000000049454e44ae426082', 'hex')

export type LogoValidationErrorCode =
  | 'invalid_format'
  | 'unsupported_mime'
  | 'too_large'
  | 'magic_mismatch'
  | 'invalid_dimensions'
  | 'invalid_image'

export class LogoValidationError extends Error {
  readonly code: LogoValidationErrorCode

  constructor(code: LogoValidationErrorCode) {
    super(code)
    this.name = 'LogoValidationError'
    this.code = code
  }
}

export type DecodedLogoAsset = {
  mimeType: BrandingLogoMimeType
  contentBase64: string
  sha256: string
  byteSize: number
  width: number | null
  height: number | null
}

function sniffMimeFromMagicBytes(buf: Buffer): BrandingLogoMimeType | null {
  if (
    buf.length >= 8
    && buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4E
    && buf[3] === 0x47
    && buf[4] === 0x0D
    && buf[5] === 0x0A
    && buf[6] === 0x1A
    && buf[7] === 0x0A
  ) {
    return 'image/png'
  }
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    return 'image/jpeg'
  }
  if (
    buf.length >= 12
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp'
  }
  return null
}

export async function decodeAndValidateLogoDataUrl(dataUrl: string): Promise<DecodedLogoAsset> {
  if (typeof dataUrl !== 'string' || dataUrl.length === 0) {
    throw new LogoValidationError('invalid_format')
  }
  if (dataUrl.length > MAX_LOGO_DATA_URL_CHARS) {
    throw new LogoValidationError('too_large')
  }

  const match = LOGO_DATA_URL_REGEX.exec(dataUrl)
  if (!match) {
    if (dataUrl.startsWith('data:')) {
      throw new LogoValidationError('unsupported_mime')
    }
    throw new LogoValidationError('invalid_format')
  }

  const declaredMime = match[1] as BrandingLogoMimeType
  const base64Payload = match[2]
  if (base64Payload.length % 4 !== 0) {
    throw new LogoValidationError('invalid_format')
  }

  const buffer = Buffer.from(base64Payload, 'base64')
  if (buffer.length === 0) {
    throw new LogoValidationError('invalid_format')
  }
  if (buffer.length > MAX_LOGO_DECODED_BYTES) {
    throw new LogoValidationError('too_large')
  }

  const sniffedMime = sniffMimeFromMagicBytes(buffer)
  if (!sniffedMime || sniffedMime !== declaredMime) {
    throw new LogoValidationError('magic_mismatch')
  }
  if (
    (sniffedMime === 'image/png' && !buffer.subarray(-PNG_END_CHUNK.length).equals(PNG_END_CHUNK))
    || (sniffedMime === 'image/webp' && buffer.readUInt32LE(4) + 8 !== buffer.length)
  ) {
    throw new LogoValidationError('invalid_image')
  }

  const dimensions = await inspectRasterImage(buffer, MAX_LOGO_DIMENSION)
  if (!dimensions.ok) throw new LogoValidationError(dimensions.reason)

  const sha256 = createHash('sha256').update(buffer).digest('hex')
  return {
    mimeType: sniffedMime,
    contentBase64: buffer.toString('base64'),
    sha256,
    byteSize: buffer.length,
    width: dimensions.width,
    height: dimensions.height,
  }
}

export function buildBrandingLogoUrl(
  tenantId: string,
  variant: 'light' | 'dark',
  sha256: string,
): string {
  return `/api/branding_profiles/logo/${encodeURIComponent(tenantId)}/${variant}?v=${sha256.slice(0, 16)}`
}
