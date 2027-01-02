export interface BracedTokenMatch {
  start: number
  end: number
  match: string
  token: string
}

export function findBracedTokens(source: string): BracedTokenMatch[] {
  const matches: BracedTokenMatch[] = []
  let searchFrom = 0

  while (true) {
    const opening = source.indexOf('{{', searchFrom)
    if (opening === -1) break
    const closing = source.indexOf('}', opening + 2)
    if (closing === -1) break
    searchFrom = closing + 1
    if (closing === opening + 2 || source[closing + 1] !== '}') continue
    searchFrom = closing + 2
    matches.push({
      start: opening,
      end: searchFrom,
      match: source.slice(opening, searchFrom),
      token: source.slice(opening + 2, closing),
    })
  }

  return matches
}

export function hasBracedToken(source: string): boolean {
  let searchFrom = 0

  while (true) {
    const opening = source.indexOf('{{', searchFrom)
    if (opening === -1) return false
    const closing = source.indexOf('}', opening + 2)
    if (closing === -1) return false
    if (closing > opening + 2 && source[closing + 1] === '}') return true
    searchFrom = closing + 1
  }
}

export function extractSingleBracedToken(source: string): string | null {
  if (source.length <= 4 || !source.startsWith('{{') || !source.endsWith('}}')) {
    return null
  }
  const closing = source.indexOf('}', 2)
  if (closing !== source.length - 2) {
    return null
  }
  return source.slice(2, closing)
}

export function replaceBracedTokens(
  source: string,
  replaceToken: (match: string, token: string) => string,
): string {
  const parts: string[] = []
  let copiedUntil = 0
  let searchFrom = 0

  while (true) {
    const opening = source.indexOf('{{', searchFrom)
    if (opening === -1) break
    const closing = source.indexOf('}', opening + 2)
    if (closing === -1) break
    searchFrom = closing + 1
    if (closing === opening + 2 || source[closing + 1] !== '}') continue
    searchFrom = closing + 2
    parts.push(
      source.slice(copiedUntil, opening),
      replaceToken(source.slice(opening, searchFrom), source.slice(opening + 2, closing)),
    )
    copiedUntil = searchFrom
  }

  if (copiedUntil === 0) return source
  parts.push(source.slice(copiedUntil))
  return parts.join('')
}
