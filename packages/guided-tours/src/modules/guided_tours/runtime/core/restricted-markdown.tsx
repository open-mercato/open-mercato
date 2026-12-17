import * as React from 'react'

export type MarkdownNode =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'code'; text: string }
  | { type: 'link'; text: string; href: string; external: boolean }

const TOKEN_PATTERN = /\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]*)\)/g

export function classifyLinkTarget(url: string): { href: string; external: boolean } | null {
  if (url.length === 0 || /[\s\\]/.test(url)) return null
  if (url.startsWith('/') && !url.startsWith('//')) return { href: url, external: false }
  if (!url.toLowerCase().startsWith('https://')) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.hostname.length > 0 ? { href: parsed.href, external: true } : null
  } catch {
    return null
  }
}

export function parseRestrictedMarkdown(source: string): MarkdownNode[] {
  const nodes: MarkdownNode[] = []
  let cursor = 0
  const pushText = (text: string) => {
    if (text.length > 0) nodes.push({ type: 'text', text })
  }
  for (const match of source.matchAll(TOKEN_PATTERN)) {
    const start = match.index ?? 0
    pushText(source.slice(cursor, start))
    cursor = start + match[0].length
    if (match[1] !== undefined) {
      nodes.push({ type: 'bold', text: match[1] })
    } else if (match[2] !== undefined) {
      nodes.push({ type: 'code', text: match[2] })
    } else {
      const target = classifyLinkTarget(match[4] ?? '')
      if (target) nodes.push({ type: 'link', text: match[3] ?? '', ...target })
      else pushText(match[0])
    }
  }
  pushText(source.slice(cursor))
  return nodes
}

export function RestrictedMarkdown({ source }: { source: string }) {
  const nodes = React.useMemo(() => parseRestrictedMarkdown(source), [source])
  return (
    <>
      {nodes.map((node, index) => {
        switch (node.type) {
          case 'bold':
            return <strong key={index}>{node.text}</strong>
          case 'code':
            return (
              <code key={index} className="rounded-sm bg-muted px-1 font-mono text-xs">
                {node.text}
              </code>
            )
          case 'link':
            return (
              <a
                key={index}
                href={node.href}
                rel="noopener noreferrer"
                target={node.external ? '_blank' : undefined}
                className="text-primary underline underline-offset-2"
              >
                {node.text}
              </a>
            )
          default:
            return <React.Fragment key={index}>{node.text}</React.Fragment>
        }
      })}
    </>
  )
}
