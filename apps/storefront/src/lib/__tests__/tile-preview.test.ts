import { TILE_PREVIEW_PHOTOS, toTilePreview } from '../tile-preview'
import type { StorefrontVariant } from '../types'

const ID_A = '1fdc56b6-519f-43a7-b631-c085ea1859a9'
const ID_B = '42ace8b2-1415-4b54-9840-ba0328f5f923'
const resolve = (url: string) => `https://shop.test${url}`

function variant(optionValues: Record<string, string>, canFulfil: boolean): StorefrontVariant {
  return { id: JSON.stringify(optionValues), name: null, sku: null, optionValues, isDefault: false, price: null, priceTiers: [], availability: { state: canFulfil ? 'in_stock' : 'out_of_stock', canFulfil, leadTimeDays: null, releaseAt: null }, weightValue: null, weightUnit: null }
}

describe('toTilePreview', () => {
  it('starts with the list photo and never repeats an attachment addressed two ways', () => {
    const preview = toTilePreview({
      defaultMediaUrl: `/api/attachments/image/${ID_A}/huila.jpg`,
      media: [
        { id: 'm2', url: `/api/attachments/file/${ID_B}`, alt: null, sortOrder: 2 },
        { id: 'm1', url: `/api/attachments/file/${ID_A}`, alt: null, sortOrder: 1 },
      ],
      optionSchema: null,
      variants: [],
    }, resolve)
    expect(preview.photos).toEqual([`https://shop.test/api/attachments/image/${ID_A}/huila.jpg`, `https://shop.test/api/attachments/file/${ID_B}`])
    expect(preview.option).toBeNull()
  })

  it('caps the photos', () => {
    const media = Array.from({ length: TILE_PREVIEW_PHOTOS + 3 }, (_, index) => ({ id: `m${index}`, url: `/media/${index}.jpg`, alt: null, sortOrder: index }))
    expect(toTilePreview({ defaultMediaUrl: null, media, optionSchema: null, variants: [] }, resolve).photos).toHaveLength(TILE_PREVIEW_PHOTOS)
  })

  it('lists the first option and marks a value no variant can deliver', () => {
    const preview = toTilePreview({
      defaultMediaUrl: null,
      media: [],
      optionSchema: null,
      variants: [variant({ size: '250 g', grind: 'Beans' }, true), variant({ size: '1 kg', grind: 'Beans' }, false), variant({ size: '250 g', grind: 'Filter' }, false)],
    }, resolve)
    expect(preview.option).toEqual({ label: 'Size', values: [{ label: '250 g', available: true }, { label: '1 kg', available: false }] })
  })
})
