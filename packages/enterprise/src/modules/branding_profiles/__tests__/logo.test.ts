import {
  buildBrandingLogoUrl,
  decodeAndValidateLogoDataUrl,
  LogoValidationError,
  MAX_LOGO_DECODED_BYTES,
} from '../lib/logo'

// Valid 1x1 PNG (67 bytes)
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`

const TINY_JPEG_DATA_URL = 'data:image/jpeg;base64,/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgj/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABykX//Z'
const TINY_WEBP_DATA_URL = 'data:image/webp;base64,UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA='
const WIDE_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAEAEAAAABCAIAAAA+gZcVAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAUklEQVRoge3aMQ0AAAzDsPAn3dHYYSkIfKeVCBAgQIAAAQIECBAgQIAAAQIECBAgQIAAAQIECBAgQIAAAQIECBAgQIAAgb0f7A9aA/HhnZ8C8gAAAABJRU5ErkJggg=='

describe('branding_profiles/lib/logo', () => {
  it('decodes valid PNG, JPEG, and WebP data URLs and extracts dimensions and sha256', async () => {
    const png = await decodeAndValidateLogoDataUrl(TINY_PNG_DATA_URL)
    expect(png.mimeType).toBe('image/png')
    expect(png.width).toBe(1)
    expect(png.height).toBe(1)
    expect(png.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(png.byteSize).toBeGreaterThan(0)
    expect(buildBrandingLogoUrl('t-1', 'light', png.sha256)).toBe(
      `/api/branding_profiles/logo/t-1/light?v=${png.sha256.slice(0, 16)}`,
    )

    const jpeg = await decodeAndValidateLogoDataUrl(TINY_JPEG_DATA_URL)
    expect(jpeg).toMatchObject({ mimeType: 'image/jpeg', width: 1, height: 1 })

    const webp = await decodeAndValidateLogoDataUrl(TINY_WEBP_DATA_URL)
    expect(webp.mimeType).toBe('image/webp')
    expect(webp.width).toBe(1)
    expect(webp.height).toBe(1)
  })

  it('rejects SVG, HTML spoofed as PNG, MIME mismatches, and oversized logos (> 256 KB)', async () => {
    await expect(decodeAndValidateLogoDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).rejects.toThrow(LogoValidationError)

    const htmlAsPng = `data:image/png;base64,${Buffer.from('<html><script>alert(1)</script></html>').toString('base64')}`
    await expect(decodeAndValidateLogoDataUrl(htmlAsPng)).rejects.toThrow(expect.objectContaining({ code: 'magic_mismatch' }))

    const pngAsJpeg = `data:image/jpeg;base64,${TINY_PNG_BASE64}`
    await expect(decodeAndValidateLogoDataUrl(pngAsJpeg)).rejects.toThrow(expect.objectContaining({ code: 'magic_mismatch' }))

    // Oversized decoded PNG (> 256 KB)
    const oversized = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
      Buffer.alloc(MAX_LOGO_DECODED_BYTES + 1),
    ])
    const oversizedUrl = `data:image/png;base64,${oversized.toString('base64')}`
    await expect(decodeAndValidateLogoDataUrl(oversizedUrl)).rejects.toThrow(expect.objectContaining({ code: 'too_large' }))
  })

  it.each([TINY_PNG_DATA_URL, TINY_JPEG_DATA_URL, TINY_WEBP_DATA_URL])(
    'rejects incomplete raster files (%#)',
    async (dataUrl) => {
      const [prefix, payload] = dataUrl.split(',')
      const truncated = Buffer.from(payload, 'base64').subarray(0, -4).toString('base64')
      await expect(decodeAndValidateLogoDataUrl(`${prefix},${truncated}`)).rejects.toMatchObject({
        code: 'invalid_image',
      })
    },
  )

  it('rejects a decodable logo when either dimension exceeds the limit', async () => {
    await expect(decodeAndValidateLogoDataUrl(WIDE_PNG_DATA_URL)).rejects.toMatchObject({
      code: 'invalid_dimensions',
    })
  })
})
