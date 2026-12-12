export const ADAPTIVE_CARD_MAX_BYTES = 80 * 1024
const CARD_BYTE_BUDGET = 60 * 1024
const MAX_TITLE_CHARS = 300
const MAX_LINK_LABEL_CHARS = 100
const ELLIPSIS = '…'

export type TeamsCardInput = {
  title: string
  body?: string | null
  linkHref?: string | null
  linkLabel?: string | null
}

export type TeamsAdaptiveCard = {
  type: 'AdaptiveCard'
  $schema: string
  version: '1.5'
  body: Array<Record<string, unknown>>
  actions?: Array<Record<string, unknown>>
}

const MARKDOWN_SPECIALS = /([\\`*_{}[\]()#+!|<>~])/g

export function escapeCardMarkdown(value: string): string {
  return value.replace(MARKDOWN_SPECIALS, '\\$1')
}

export function sanitizeCardHref(href: string | null | undefined): string | null {
  if (typeof href !== 'string') return null
  const trimmed = href.trim()
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null
  } catch {
    return null
  }
}

function truncate(value: string, maxChars: number): string {
  const chars = Array.from(value)
  if (chars.length <= maxChars) return value
  return chars.slice(0, Math.max(0, maxChars - 1)).join('') + ELLIPSIS
}

function byteLength(card: TeamsAdaptiveCard): number {
  return Buffer.byteLength(JSON.stringify(card), 'utf8')
}

function assemble(input: TeamsCardInput, href: string | null, bodyText: string): TeamsAdaptiveCard {
  const body: Array<Record<string, unknown>> = [
    {
      type: 'TextBlock',
      text: escapeCardMarkdown(truncate(input.title, MAX_TITLE_CHARS)),
      weight: 'Bolder',
      size: 'Medium',
      wrap: true,
    },
  ]
  if (bodyText) body.push({ type: 'TextBlock', text: bodyText, wrap: true })
  const card: TeamsAdaptiveCard = {
    type: 'AdaptiveCard',
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    version: '1.5',
    body,
  }
  if (href) {
    const label = input.linkLabel?.trim() ? truncate(input.linkLabel.trim(), MAX_LINK_LABEL_CHARS) : 'Open'
    card.actions = [{ type: 'Action.OpenUrl', title: label, url: href }]
  }
  return card
}

export function buildAdaptiveCard(input: TeamsCardInput): TeamsAdaptiveCard {
  const href = sanitizeCardHref(input.linkHref)
  const rawBody = input.body ?? ''
  let low = 0
  let high = Array.from(rawBody).length
  const render = (chars: number) => assemble(input, href, escapeCardMarkdown(truncate(rawBody, chars)))
  if (byteLength(render(high)) <= CARD_BYTE_BUDGET) return render(high)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (byteLength(render(mid)) <= CARD_BYTE_BUDGET) low = mid
    else high = mid - 1
  }
  return render(low)
}
