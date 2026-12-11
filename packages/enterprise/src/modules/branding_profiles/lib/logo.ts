import { createHash } from 'node:crypto'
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

export type LogoValidationErrorCode =
  | 'invalid_format'
  | 'unsupported_mime'
  | 'too_large'
  | 'magic_mismatch'
  | 'invalid_dimensions'

export class LogoValidationError extends Error {
  readonly code: LogoValidationErrorCode

  constructor(code: LogoValidationErrorCode, message: string) {
    super(message)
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

function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return { width, height }
}

function parseWebpDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 30) return null
  const chunk = buf.toString('ascii', 12, 16)
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
    return { width, height }
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2F) {
    const bits = buf.readUInt32LE(21)
    const width = (bits & 0x3FFF) + 1
    const height = ((bits >> 14) & 0x3FFF) + 1
    return { width, height }
  }
  if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9D && buf[24] === 0x01 && buf[25] === 0x2A) {
    const width = buf.readUInt16LE(26) & 0x3FFF
    const height = buf.readUInt16LE(28) & 0x3FFF
    return { width, height }
  }
  return null
}

export function decodeAndValidateLogoDataUrl(
  dataUrl: string,
  declaredDimensions?: { width?: number | null; height?: number | null },
): DecodedLogoAsset {
  if (typeof dataUrl !== 'string' || dataUrl.length === 0) {
    throw new LogoValidationError('invalid_format', 'Logo must be a valid base64 data URL.')
  }
  if (dataUrl.length > MAX_LOGO_DATA_URL_CHARS) {
    throw new LogoValidationError('too_large', 'Logo exceeds the 256 KB size limit.')
  }

  const match = LOGO_DATA_URL_REGEX.exec(dataUrl)
  if (!match) {
    if (dataUrl.startsWith('data:')) {
      throw new LogoValidationError('unsupported_mime', 'Only PNG, JPEG, and WebP logos are supported.')
    }
    throw new LogoValidationError('invalid_format', 'Logo must be a valid PNG, JPEG, or WebP base64 data URL.')
  }

  const declaredMime = match[1] as BrandingLogoMimeType
  const base64Payload = match[2]
  if (base64Payload.length % 4 !== 0) {
    throw new LogoValidationError('invalid_format', 'Logo base64 payload is malformed.')
  }

  const buffer = Buffer.from(base64Payload, 'base64')
  if (buffer.length === 0) {
    throw new LogoValidationError('invalid_format', 'Logo payload is empty.')
  }
  if (buffer.length > MAX_LOGO_DECODED_BYTES) {
    throw new LogoValidationError('too_large', 'Logo exceeds the 256 KB decoded size limit.')
  }

  const sniffedMime = sniffMimeFromMagicBytes(buffer)
  if (!sniffedMime || sniffedMime !== declaredMime) {
    throw new LogoValidationError(
      'magic_mismatch',
      'Logo file content does not match the declared image type.',
    )
  }

  const parsedDims = sniffedMime === 'image/png'
    ? parsePngDimensions(buffer)
    : sniffedMime === 'image/webp'
      ? parseWebpDimensions(buffer)
      : null

  const width = parsedDims?.width ?? declaredDimensions?.width ?? null
  const height = parsedDims?.height ?? declaredDimensions?.height ?? null

  if (
    (width !== null && (!Number.isInteger(width) || width <= 0 || width > MAX_LOGO_DIMENSION))
    || (height !== null && (!Number.isInteger(height) || height <= 0 || height > MAX_LOGO_DIMENSION))
  ) {
    throw new LogoValidationError('invalid_dimensions', 'Logo image dimensions are invalid.')
  }

  const sha256 = createHash('sha256').update(buffer).digest('hex')
  return {
    mimeType: sniffedMime,
    contentBase64: buffer.toString('base64'),
    sha256,
    byteSize: buffer.length,
    width,
    height,
  }
}

export function buildBrandingLogoUrl(
  tenantId: string,
  variant: 'light' | 'dark',
  sha256: string,
): string {
  return `/api/branding_profiles/logo/${encodeURIComponent(tenantId)}/${variant}?v=${sha256.slice(0, 16)}`
}
