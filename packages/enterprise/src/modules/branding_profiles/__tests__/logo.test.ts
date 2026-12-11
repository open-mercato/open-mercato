import {
  buildBrandingLogoUrl,
  decodeAndValidateLogoDataUrl,
  LogoValidationError,
  MAX_LOGO_DECODED_BYTES,
} from '../lib/logo'

// Valid 1x1 PNG (67 bytes)
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`

// Minimal valid JPEG header bytes
const TINY_JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0xFF, 0xD9]).toString('base64')}`

// Minimal valid WebP VP8L 1x1 lossless image
const TINY_WEBP_BUF = Buffer.from([
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x1A, 0x00, 0x00, 0x00, // size
  0x57, 0x45, 0x42, 0x50, // WEBP
  0x56, 0x50, 0x38, 0x4C, // VP8L
  0x0E, 0x00, 0x00, 0x00, // chunk len
  0x2F, 0x00, 0x00, 0x00, 0x00, // 1x1
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
])
const TINY_WEBP_DATA_URL = `data:image/webp;base64,${TINY_WEBP_BUF.toString('base64')}`

describe('branding_profiles/lib/logo', () => {
  it('decodes valid PNG, JPEG, and WebP data URLs and extracts PNG/WebP dimensions and sha256', () => {
    const png = decodeAndValidateLogoDataUrl(TINY_PNG_DATA_URL)
    expect(png.mimeType).toBe('image/png')
    expect(png.width).toBe(1)
    expect(png.height).toBe(1)
    expect(png.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(png.byteSize).toBeGreaterThan(0)
    expect(buildBrandingLogoUrl('t-1', 'light', png.sha256)).toBe(
      `/api/branding_profiles/logo/t-1/light?v=${png.sha256.slice(0, 16)}`,
    )

    const jpeg = decodeAndValidateLogoDataUrl(TINY_JPEG_DATA_URL)
    expect(jpeg.mimeType).toBe('image/jpeg')

    const webp = decodeAndValidateLogoDataUrl(TINY_WEBP_DATA_URL)
    expect(webp.mimeType).toBe('image/webp')
    expect(webp.width).toBe(1)
    expect(webp.height).toBe(1)
  })

  it('rejects SVG, HTML spoofed as PNG, MIME mismatches, and oversized logos (> 256 KB)', () => {
    expect(() => decodeAndValidateLogoDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toThrow(LogoValidationError)

    const htmlAsPng = `data:image/png;base64,${Buffer.from('<html><script>alert(1)</script></html>').toString('base64')}`
    expect(() => decodeAndValidateLogoDataUrl(htmlAsPng)).toThrow(expect.objectContaining({ code: 'magic_mismatch' }))

    const pngAsJpeg = `data:image/jpeg;base64,${TINY_PNG_BASE64}`
    expect(() => decodeAndValidateLogoDataUrl(pngAsJpeg)).toThrow(expect.objectContaining({ code: 'magic_mismatch' }))

    // Oversized decoded PNG (> 256 KB)
    const oversized = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
      Buffer.alloc(MAX_LOGO_DECODED_BYTES + 1),
    ])
    const oversizedUrl = `data:image/png;base64,${oversized.toString('base64')}`
    expect(() => decodeAndValidateLogoDataUrl(oversizedUrl)).toThrow(expect.objectContaining({ code: 'too_large' }))
  })
})
