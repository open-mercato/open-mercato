import { NextResponse } from 'next/server'
import { getSuggestions } from '@/lib/api'
import { readEnvironment } from '@/lib/api-core'
import { EMPTY_SUGGESTIONS, SUGGESTION_LIMIT, normalizeSuggestionQuery, toSuggestionPayload } from '@/lib/suggestions'

const HEADERS = { 'Cache-Control': 'private, no-store' }

export async function GET(request: Request) {
  const query = normalizeSuggestionQuery(new URL(request.url).searchParams.get('q'))
  if (!query) return NextResponse.json(EMPTY_SUGGESTIONS, { headers: HEADERS })
  try {
    const suggestions = await getSuggestions(query, SUGGESTION_LIMIT)
    return NextResponse.json(toSuggestionPayload(suggestions, readEnvironment()), { headers: HEADERS })
  } catch {
    return NextResponse.json(EMPTY_SUGGESTIONS, { headers: HEADERS })
  }
}
