import sharp from 'sharp'

/** @internal */
export async function inspectRasterImage(
  bytes: Buffer,
  maxDimension: number,
): Promise<
  | { ok: true; width: number; height: number }
  | { ok: false; reason: 'invalid_image' | 'invalid_dimensions' }
> {
  const maxPixels = maxDimension ** 2
  try {
    const image = sharp(bytes, { animated: true, failOn: 'warning', limitInputPixels: maxPixels })
    const { width, height, pageHeight, pages = 1 } = await image.metadata()
    const frameHeight = pageHeight ?? height
    if (
      !width || !frameHeight || width > maxDimension || frameHeight > maxDimension
      || width * frameHeight * pages > maxPixels
    ) {
      return { ok: false, reason: 'invalid_dimensions' }
    }

    await image.raw().toBuffer()
    return { ok: true, width, height: frameHeight }
  } catch {
    return { ok: false, reason: 'invalid_image' }
  }
}
