import { NextResponse } from 'next/server'
import { getProductDetail } from '@/lib/api'
import { readEnvironment, resolveMediaUrl } from '@/lib/api-core'
import { EMPTY_TILE_PREVIEW, toTilePreview } from '@/lib/tile-preview'

const PRODUCT_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/
const PHOTO_WIDTH = 800
const HEADERS = { 'Cache-Control': 'private, max-age=60' }

export async function GET(request: Request) {
  const key = new URL(request.url).searchParams.get('key')
  if (!key || !PRODUCT_KEY.test(key)) return NextResponse.json(EMPTY_TILE_PREVIEW, { headers: HEADERS })
  try {
    const environment = readEnvironment()
    const product = await getProductDetail(key)
    return NextResponse.json(toTilePreview(product, (url) => resolveMediaUrl(url, environment, PHOTO_WIDTH)), { headers: HEADERS })
  } catch {
    return NextResponse.json(EMPTY_TILE_PREVIEW, { headers: HEADERS })
  }
}
