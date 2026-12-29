import { selectableOptions } from './product-detail'
import type { StorefrontProductDetail } from './types'

export const TILE_PREVIEW_PHOTOS = 5

export type TilePreviewValue = { label: string; available: boolean }

export type TilePreview = {
  photos: string[]
  option: { label: string; values: TilePreviewValue[] } | null
}

export const EMPTY_TILE_PREVIEW: TilePreview = { photos: [], option: null }

const ATTACHMENT = /\/api\/attachments\/(?:image|file)\/([0-9a-f-]{36})/i

/** The list photo and the gallery can address one attachment in two ways (with and without the file name). */
function photoIdentity(url: string): string {
  return ATTACHMENT.exec(url)?.[1]?.toLowerCase() ?? url
}

/**
 * What a product tile reveals on hover: its first few photos, starting with the one the list already shows,
 * and the values of its first option, each marked by whether some variant with it can be bought.
 */
export function toTilePreview(product: Pick<StorefrontProductDetail, 'media' | 'defaultMediaUrl' | 'optionSchema' | 'variants'>, resolve: (url: string) => string | null): TilePreview {
  const ordered = [...product.media].sort((first, second) => first.sortOrder - second.sortOrder).map((entry) => entry.url)
  const seen = new Set<string>()
  const photos: string[] = []
  for (const url of [product.defaultMediaUrl, ...ordered]) {
    const resolved = url ? resolve(url) : null
    const identity = url ? photoIdentity(url) : null
    if (!resolved || !identity || seen.has(identity)) continue
    seen.add(identity)
    photos.push(resolved)
  }

  const option = selectableOptions(product).find((entry) => (entry.choices?.length ?? 0) > 1)
  if (!option) return { photos: photos.slice(0, TILE_PREVIEW_PHOTOS), option: null }
  const values = (option.choices ?? []).map((choice) => ({
    label: choice.label ?? choice.code,
    available: product.variants.some((variant) => variant.optionValues[option.code] === choice.code && variant.availability.canFulfil),
  }))
  return { photos: photos.slice(0, TILE_PREVIEW_PHOTOS), option: { label: option.label, values } }
}
