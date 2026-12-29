import { NextResponse } from 'next/server'
import { getProductList } from '@/lib/api'
import { parseListingState, toApiQuery, type ListingSearchParams } from '@/lib/listing'

const CATEGORY_SLUG = /^[A-Za-z0-9_-]{1,255}$/

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const entries: ListingSearchParams = Object.fromEntries(params.entries())
  const query = toApiQuery(parseListingState(entries), 1, 1)
  const categorySlug = params.get('categorySlug')
  if (categorySlug && CATEGORY_SLUG.test(categorySlug)) query.set('categorySlug', categorySlug)
  try {
    const list = await getProductList(query)
    return NextResponse.json({ total: list.total }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch {
    return NextResponse.json({ total: null }, { headers: { 'Cache-Control': 'private, no-store' } })
  }
}
