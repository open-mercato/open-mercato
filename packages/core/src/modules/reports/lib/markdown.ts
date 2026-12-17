/**
 * Minimal, safe markdown for dashboard text tiles (spec 5 §2): headings,
 * paragraphs, bullet / numbered lists, bold, italic, inline code and links.
 * No HTML is ever produced — the renderer builds React elements from this
 * tree, so raw `<tags>` stay literal text. Links are kept only for `http:`,
 * `https:` and internal paths (`/backend/...`); anything else renders as text.
 */

export type MarkdownInline =
  | { type: 'text'; text: string }
  | { type: 'strong'; children: MarkdownInline[] }
  | { type: 'em'; children: MarkdownInline[] }
  | { type: 'code'; text: string }
  | { type: 'link'; href: string; children: MarkdownInline[] }

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3; children: MarkdownInline[] }
  | { type: 'paragraph'; children: MarkdownInline[] }
  | { type: 'list'; ordered: boolean; items: MarkdownInline[][] }

export function sanitizeHref(raw: string): string | null {
  const href = raw.trim()
  if (!href) return null
  if (href.startsWith('/') && !href.startsWith('//') && !href.startsWith('/\\')) return href
  try {
    const url = new URL(href)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

const INLINE_PATTERN = /(\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\))/

export function parseInline(text: string, depth = 0): MarkdownInline[] {
  const out: MarkdownInline[] = []
  let rest = text
  while (rest.length) {
    const match = depth < 4 ? INLINE_PATTERN.exec(rest) : null
    if (!match) {
      out.push({ type: 'text', text: rest })
      break
    }
    if (match.index > 0) out.push({ type: 'text', text: rest.slice(0, match.index) })
    const [whole, , strongA, strongB, emA, emB, code, linkText, linkHref] = match
    if (strongA !== undefined || strongB !== undefined) {
      out.push({ type: 'strong', children: parseInline(strongA ?? strongB ?? '', depth + 1) })
    } else if (emA !== undefined || emB !== undefined) {
      out.push({ type: 'em', children: parseInline(emA ?? emB ?? '', depth + 1) })
    } else if (code !== undefined) {
      out.push({ type: 'code', text: code })
    } else if (linkText !== undefined && linkHref !== undefined) {
      const href = sanitizeHref(linkHref)
      const children = parseInline(linkText, depth + 1)
      if (href) out.push({ type: 'link', href, children })
      else out.push(...children)
    }
    rest = rest.slice(match.index + whole.length)
  }
  return mergeText(out)
}

function mergeText(nodes: MarkdownInline[]): MarkdownInline[] {
  const out: MarkdownInline[] = []
  for (const node of nodes) {
    const last = out[out.length - 1]
    if (node.type === 'text' && last?.type === 'text') last.text += node.text
    else out.push(node)
  }
  return out
}

const HEADING = /^(#{1,3})\s+(.*)$/
const BULLET = /^\s*[-*+]\s+(.*)$/
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/

export function parseMarkdown(source: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  let paragraph: string[] = []
  const state: { list: { ordered: boolean; items: MarkdownInline[][] } | null } = { list: null }
  const flushParagraph = () => {
    if (paragraph.length) blocks.push({ type: 'paragraph', children: parseInline(paragraph.join(' ')) })
    paragraph = []
  }
  const flushList = () => {
    if (state.list) blocks.push({ type: 'list', ordered: state.list.ordered, items: state.list.items })
    state.list = null
  }
  for (const line of lines) {
    if (!line.trim()) {
      flushParagraph()
      flushList()
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      flushParagraph()
      flushList()
      blocks.push({ type: 'heading', level: heading[1].length as 1 | 2 | 3, children: parseInline(heading[2].trim()) })
      continue
    }
    const bullet = BULLET.exec(line)
    const numbered = bullet ? null : NUMBERED.exec(line)
    if (bullet || numbered) {
      flushParagraph()
      const ordered = Boolean(numbered)
      if (state.list && state.list.ordered !== ordered) flushList()
      const current = state.list ?? { ordered, items: [] }
      state.list = current
      current.items.push(parseInline((bullet ?? numbered)![1].trim()))
      continue
    }
    flushList()
    paragraph.push(line.trim())
  }
  flushParagraph()
  flushList()
  return blocks
}

function inlineText(nodes: readonly MarkdownInline[]): string {
  return nodes.map((node) => (node.type === 'text' || node.type === 'code' ? node.text : inlineText(node.children))).join('')
}

/** Plain text of a markdown document (PDF, previews). */
export function markdownToPlainText(source: string): string {
  return parseMarkdown(source)
    .map((block) => (block.type === 'list' ? block.items.map((item) => `• ${inlineText(item)}`).join('\n') : inlineText(block.children)))
    .join('\n')
}
