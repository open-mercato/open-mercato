import { createHash } from 'node:crypto'
import type { InboxEmail, ThreadMessage } from '../data/entities'
import { htmlToPlainText } from './htmlToPlainText'

export interface ParsedEmail {
  messageId?: string | null
  from: { name?: string; email: string }
  to: { name?: string; email: string }[]
  subject: string
  replyTo?: string | null
  inReplyTo?: string | null
  references?: string[] | null
  rawText?: string | null
  rawHtml?: string | null
  cleanedText: string
  threadMessages: ThreadMessage[]
  detectedLanguage?: string | null
  contentHash: string
}

const SIGNATURE_PATTERNS = [
  /^--\s*$/m,
  /^Sent from my (iPhone|iPad|Android|Galaxy|Samsung|Pixel)/m,
  /^Get Outlook for/m,
  /^_{10,}/m,
  /^Regards,?\s*$/m,
  /^Best,?\s*$/m,
  /^Thanks,?\s*$/m,
  /^Cheers,?\s*$/m,
  /^Kind regards,?\s*$/m,
  /^Best regards,?\s*$/m,
]

const QUOTE_PATTERNS = [
  /^On .+ wrote:\s*$/m,
  /^>+\s/m,
  /^From:\s/m,
  /^-{3,}\s*Original Message\s*-{3,}/m,
  /^-{3,}\s*Forwarded message\s*-{3,}/m,
  /^Begin forwarded message:/m,
]

const DATE_HEADER_PATTERN = /^Date:\s*(.+)$/m

function stripSignature(text: string): string {
  const lines = text.split('\n')
  let cutIndex = lines.length
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (SIGNATURE_PATTERNS.some((p) => p.test(line))) {
      cutIndex = i
      break
    }
  }
  return lines.slice(0, cutIndex).join('\n').trimEnd()
}

function stripQuotedReplies(text: string): string {
  const lines = text.split('\n')
  const cleanLines: string[] = []
  let inQuote = false

  for (const line of lines) {
    if (QUOTE_PATTERNS.some((p) => p.test(line))) {
      inQuote = true
      continue
    }
    if (inQuote && line.startsWith('>')) {
      continue
    }
    if (inQuote && line.trim() === '') {
      continue
    }
    if (inQuote && !line.startsWith('>') && line.trim().length > 0) {
      inQuote = false
    }
    if (!inQuote) {
      cleanLines.push(line)
    }
  }

  return cleanLines.join('\n').trimEnd()
}

function stripHtml(html: string): string {
  return htmlToPlainText(html)
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/ {2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function emailContentHash(subject: string, from: string, text: string | null, html: string | null): string {
  // Include both MIME alternatives, before extraction truncation or quote removal.
  // Frame the fields so punctuation in a subject cannot change their boundaries.
  return createHash('sha256')
    .update(JSON.stringify(['inbox-v2', subject, from, normalizeText(text ?? ''), normalizeText(html ?? '')]))
    .digest('hex')
}

// Only use a historical key to locate a candidate for full comparison.
export function legacyContentHash(email: ParsedEmail): string {
  const text = email.rawText || stripHtml(email.rawHtml ?? '')
  const input = `${email.subject}|${email.from.email}|${text.slice(0, 500)}`
  return createHash('sha256').update(input.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex')
}

function parseAddressField(value: string | undefined | null): { name?: string; email: string } {
  if (!value) return { email: '' }
  const match = value.match(/^(.*?)\s*<([^>]+)>$/)
  if (match) {
    return { name: match[1].trim().replace(/(?:^["']|["']$)/g, ''), email: match[2].trim().toLowerCase() }
  }
  return { email: value.trim().toLowerCase() }
}

export function parseAddressListField(value: string | string[] | undefined | null): { name?: string; email: string }[] {
  if (!value) return []
  const list: string[] = []
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (typeof entry !== 'string') continue
    // A quoted display name may contain a comma, even in a single To field.
    let quoted = false
    let start = 0
    for (let i = 0; i < entry.length; i++) {
      if (quoted && entry[i] === '\\') {
        i++
        continue
      }
      if (entry[i] === '"') quoted = !quoted
      if (entry[i] === ',' && !quoted) {
        list.push(entry.slice(start, i))
        start = i + 1
      }
    }
    list.push(entry.slice(start))
  }
  return list.map((v) => parseAddressField(v.trim())).filter((a) => a.email)
}

function parseDateFromBlock(block: string): string {
  const match = block.match(DATE_HEADER_PATTERN)
  if (match) {
    const parsed = new Date(match[1].trim())
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString()
    }
  }
  return new Date().toISOString()
}

const FORWARDED_SEPARATOR_PATTERN = /^-{3,}\s*(?:Original Message|Forwarded message)\s*-{3,}$/
const STRICT_DATE_VALUE_PATTERN = /^[A-Za-z0-9,:\-+/. ]{4,64}$/

function isThreadSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  if (FORWARDED_SEPARATOR_PATTERN.test(trimmed)) return true
  return trimmed.startsWith('On ') && trimmed.endsWith(' wrote:') && trimmed.length >= 11
}

function parseAddressListPreservingAll(rawValue: string): {
  addresses: { name?: string; email: string }[]
  complete: boolean
} {
  const trimmed = rawValue.trim()
  if (!trimmed || trimmed.length > MAX_ADDRESS_FIELD_LENGTH) {
    return { addresses: [], complete: false }
  }
  const addresses = parseAddressListField(trimmed)
  if (addresses.length === 0) {
    return { addresses: [], complete: false }
  }
  let quoted = false
  let start = 0
  let nonEmptySegments = 0
  for (let index = 0; index <= trimmed.length; index++) {
    if (index < trimmed.length) {
      if (quoted && trimmed[index] === '\\') {
        index++
        continue
      }
      if (trimmed[index] === '"') {
        quoted = !quoted
        continue
      }
      if (trimmed[index] !== ',' || quoted) continue
    }
    if (trimmed.slice(start, index).trim().length > 0) nonEmptySegments++
    start = index + 1
  }
  return { addresses, complete: addresses.length === nonEmptySegments }
}

function parseInlineHeaders(lines: string[]): {
  from: { name?: string; email: string }
  to: { name?: string; email: string }[]
  cc: { name?: string; email: string }[]
  subject?: string
  date?: string
  preservedLines: string[]
  bodyStart: number
} {
  let from: { name?: string; email: string } = { email: '' }
  let hasFrom = false
  const to: { name?: string; email: string }[] = []
  const cc: { name?: string; email: string }[] = []
  let subject: string | undefined
  let hasSubject = false
  let date: string | undefined
  let hasDate = false
  const preservedLines: string[] = []
  let lastHeaderLine = -1

  for (let index = 0; index < lines.length && index < 10; index++) {
    const line = lines[index]
    const fromMatch = line.match(/^From:\s*(.+)$/i)
    if (fromMatch) {
      const parsed = parseAddressField(fromMatch[1].trim())
      if (!hasFrom && parsed.email) {
        from = parsed
        hasFrom = true
      } else {
        preservedLines.push(line)
      }
      lastHeaderLine = index
      continue
    }
    const toMatch = line.match(/^To:\s*(.+)$/i)
    if (toMatch) {
      const parsed = parseAddressListPreservingAll(toMatch[1])
      if (parsed.addresses.length > 0) to.push(...parsed.addresses)
      if (!parsed.complete) preservedLines.push(line)
      lastHeaderLine = index
      continue
    }
    const ccMatch = line.match(/^CC:\s*(.+)$/i)
    if (ccMatch) {
      const parsed = parseAddressListPreservingAll(ccMatch[1])
      if (parsed.addresses.length > 0) cc.push(...parsed.addresses)
      if (!parsed.complete) preservedLines.push(line)
      lastHeaderLine = index
      continue
    }
    const subjectMatch = line.match(/^Subject:\s*(.+)$/i)
    if (subjectMatch) {
      const value = subjectMatch[1].trim()
      if (!hasSubject && value) {
        subject = value
        hasSubject = true
      } else {
        preservedLines.push(line)
      }
      lastHeaderLine = index
      continue
    }
    const dateMatch = line.match(/^Date:\s*(.+)$/i)
    if (dateMatch) {
      const rawDate = dateMatch[1].trim()
      const parsedDate = STRICT_DATE_VALUE_PATTERN.test(rawDate) ? new Date(rawDate) : null
      if (!hasDate && parsedDate && !Number.isNaN(parsedDate.getTime())) {
        date = parsedDate.toISOString()
        hasDate = true
      } else {
        preservedLines.push(line)
      }
      lastHeaderLine = index
      continue
    }
    if (lastHeaderLine >= 0 && line.trim() === '') {
      lastHeaderLine = index
      break
    }
    if (lastHeaderLine >= 0) break
    if (line.trim() !== '') {
      preservedLines.push(line)
    }
  }

  if (lastHeaderLine < 0) {
    return { from, to, cc, subject, date, preservedLines: [], bodyStart: 0 }
  }

  return { from, to, cc, subject, date, preservedLines, bodyStart: lastHeaderLine + 1 }
}

function splitThread(text: string): ThreadMessage[] {
  const lines = text.split('\n')
  const leadLines: string[] = []
  const forwardedSegments: { separatorLine: string; lines: string[] }[] = []
  let currentSegment: { separatorLine: string; lines: string[] } | null = null

  for (const line of lines) {
    if (isThreadSeparatorLine(line)) {
      currentSegment = { separatorLine: line, lines: [] }
      forwardedSegments.push(currentSegment)
      continue
    }
    if (currentSegment) {
      currentSegment.lines.push(line)
    } else {
      leadLines.push(line)
    }
  }

  if (forwardedSegments.length === 0) {
    return [{
      from: { email: '' },
      to: [],
      date: new Date().toISOString(),
      body: normalizeText(text),
      contentType: 'text',
      isForwarded: false,
    }]
  }

  const messages: ThreadMessage[] = []
  const leadText = leadLines.join('\n')
  if (leadText.trim()) {
    messages.push({
      from: { email: '' },
      to: [],
      date: parseDateFromBlock(leadText),
      body: normalizeText(leadText),
      contentType: 'text',
      isForwarded: false,
    })
  }

  for (const segment of forwardedSegments) {
    const headers = parseInlineHeaders(segment.lines)
    const bodyLines = [
      segment.separatorLine,
      ...headers.preservedLines,
      ...segment.lines.slice(headers.bodyStart),
    ]
    const rawSegment = segment.lines.join('\n')
    messages.push({
      from: headers.from,
      to: headers.to,
      ...(headers.cc.length > 0 ? { cc: headers.cc } : {}),
      subject: headers.subject,
      date: headers.date ?? parseDateFromBlock(rawSegment),
      body: normalizeText(bodyLines.join('\n')),
      contentType: 'text',
      isForwarded: true,
    })
  }

  return messages
}

export function parseInboundEmail(payload: {
  from?: string
  to?: string | string[]
  subject?: string
  text?: string
  html?: string
  messageId?: string
  replyTo?: string
  inReplyTo?: string
  references?: string | string[]
}): ParsedEmail {
  const fromParsed = parseAddressField(payload.from)
  const toParsed = parseAddressListField(payload.to)
  const subject = payload.subject?.trim() || '(no subject)'

  const rawText = payload.text || null
  const rawHtml = payload.html || null

  let textContent = rawText || ''
  if (!textContent && rawHtml) {
    textContent = stripHtml(rawHtml)
  }

  const normalized = normalizeText(textContent)
  const withoutSignature = stripSignature(normalized)
  const cleanedText = stripQuotedReplies(withoutSignature)

  const threadMessages = splitThread(normalized)
  if (threadMessages.length > 0 && !threadMessages[0].isForwarded) {
    if (fromParsed.email) threadMessages[0].from = fromParsed
    if (toParsed.length > 0) threadMessages[0].to = toParsed
    threadMessages[0].subject = subject
  }

  const contentHash = emailContentHash(subject, fromParsed.email, rawText, rawHtml)

  const references = payload.references
    ? (Array.isArray(payload.references) ? payload.references : payload.references.split(/\s+/))
    : null

  return {
    messageId: payload.messageId || null,
    from: fromParsed,
    to: toParsed,
    subject,
    replyTo: payload.replyTo || null,
    inReplyTo: payload.inReplyTo || null,
    references,
    rawText,
    rawHtml,
    cleanedText,
    threadMessages,
    // TODO: Phase 2 — detect language via LLM or `franc` library
    detectedLanguage: null,
    contentHash,
  }
}

export function extractParticipantsFromThread(
  email: InboxEmail,
): { name: string; email: string; role: string }[] {
  const seen = new Set<string>()
  const participants: { name: string; email: string; role: string }[] = []

  // Pre-seed with the inbox's own address so it's excluded from participants
  const inboxAddress = (email.toAddress || '').toLowerCase()
  if (inboxAddress) seen.add(inboxAddress)

  const addParticipant = (name: string, addr: string, role: string) => {
    const key = addr.toLowerCase()
    if (!key || seen.has(key)) return
    seen.add(key)
    participants.push({ name, email: key, role })
  }

  if (email.threadMessages) {
    for (const msg of email.threadMessages) {
      if (msg.from?.email) {
        addParticipant(msg.from.name || '', msg.from.email, 'other')
      }
      if (msg.to) {
        for (const to of msg.to) {
          addParticipant(to.name || '', to.email, 'other')
        }
      }
      if (msg.cc) {
        for (const cc of msg.cc) {
          addParticipant(cc.name || '', cc.email, 'other')
        }
      }
    }
  }

  if (email.forwardedByAddress) {
    addParticipant(email.forwardedByName || '', email.forwardedByAddress, 'seller')
  }

  return participants
}
