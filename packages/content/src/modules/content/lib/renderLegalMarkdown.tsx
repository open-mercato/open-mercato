import * as React from 'react'

function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  if ((trimmed.startsWith('/') && !trimmed.startsWith('//')) || trimmed.startsWith('#')) return true
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:'
  } catch {
    return false
  }
}

function renderInline(text: string, keyPrefix: string, depth = 0): React.ReactNode[] {
  if (depth >= 4) return [text]
  const nodes: React.ReactNode[] = []
  const tokenRegex = /(\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|`([^`]+)`|\*([^*]+)\*)/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let tokenIndex = 0

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    const key = `${keyPrefix}-${tokenIndex++}`
    if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2]
      const href = match[3].trim()
      if (isSafeHref(href)) {
        const isExternal = href.startsWith('http://') || href.startsWith('https://')
        nodes.push(
          <a
            key={key}
            href={href}
            {...(isExternal ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
          >
            {renderInline(label, `${key}-link`, depth + 1)}
          </a>,
        )
      } else {
        nodes.push(label)
      }
    } else if (match[4] !== undefined) {
      nodes.push(<strong key={key}>{renderInline(match[4], `${key}-b`, depth + 1)}</strong>)
    } else if (match[5] !== undefined) {
      nodes.push(<code key={key}>{match[5]}</code>)
    } else if (match[6] !== undefined) {
      nodes.push(<em key={key}>{renderInline(match[6], `${key}-i`, depth + 1)}</em>)
    }
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
}

export function LegalMarkdownBody({ markdown }: { markdown: string }) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const blocks: React.ReactNode[] = []
  let i = 0
  let blockIndex = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // Headings (# through ####) — demote top-level # to h2 because ContentLayout owns h1
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const level = headingMatch[1].length
      const content = renderInline(headingMatch[2].trim(), `h-${blockIndex}`)
      const key = `block-${blockIndex++}`
      if (level <= 2) {
        blocks.push(<h2 key={key}>{content}</h2>)
      } else if (level === 3) {
        blocks.push(<h3 key={key}>{content}</h3>)
      } else {
        blocks.push(<h4 key={key}>{content}</h4>)
      }
      i += 1
      continue
    }

    // Unordered list
    if (/^[-*]\s+/.test(trimmed)) {
      const items: React.ReactNode[] = []
      const listKey = `ul-${blockIndex++}`
      let itemIdx = 0
      while (i < lines.length && /^[-*]\s+/.test((lines[i] ?? '').trim())) {
        const itemText = (lines[i] ?? '').trim().replace(/^[-*]\s+/, '')
        items.push(<li key={`${listKey}-${itemIdx}`}>{renderInline(itemText, `${listKey}-${itemIdx}`)}</li>)
        itemIdx += 1
        i += 1
      }
      blocks.push(<ul key={listKey}>{items}</ul>)
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: React.ReactNode[] = []
      const listKey = `ol-${blockIndex++}`
      let itemIdx = 0
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? '').trim())) {
        const itemText = (lines[i] ?? '').trim().replace(/^\d+\.\s+/, '')
        items.push(<li key={`${listKey}-${itemIdx}`}>{renderInline(itemText, `${listKey}-${itemIdx}`)}</li>)
        itemIdx += 1
        i += 1
      }
      blocks.push(<ol key={listKey}>{items}</ol>)
      continue
    }

    // Paragraph (consecutive non-empty plain lines)
    const paragraphLines: string[] = []
    while (
      i < lines.length &&
      (lines[i] ?? '').trim().length > 0 &&
      !/^#{1,4}\s+/.test((lines[i] ?? '').trim()) &&
      !/^[-*]\s+/.test((lines[i] ?? '').trim()) &&
      !/^\d+\.\s+/.test((lines[i] ?? '').trim())
    ) {
      paragraphLines.push((lines[i] ?? '').trim())
      i += 1
    }
    const pKey = `p-${blockIndex++}`
    blocks.push(<p key={pKey}>{renderInline(paragraphLines.join(' '), pKey)}</p>)
  }

  return <>{blocks}</>
}
