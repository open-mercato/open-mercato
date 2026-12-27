import { convert } from 'html-to-text'

const MAX_HTML_NESTING_DEPTH = 200

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

const BLOCK_HTML_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'ul',
])

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isTagNameChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // -
    code === 58 // :
  )
}

function matchesAsciiIgnoreCase(source: string, index: number, lowerNeedle: string): boolean {
  if (index + lowerNeedle.length > source.length) return false
  for (let offset = 0; offset < lowerNeedle.length; offset++) {
    let code = source.charCodeAt(index + offset)
    if (code >= 65 && code <= 90) code += 32
    if (code !== lowerNeedle.charCodeAt(offset)) return false
  }
  return true
}

function findTagClose(html: string, start: number): number {
  let quote = 0
  let expectAttrValue = false
  for (let i = start; i < html.length; i++) {
    const code = html.charCodeAt(i)
    if (quote !== 0) {
      if (code === quote) quote = 0
      continue
    }
    if (code === 62) {
      return i
    }
    if (code === 61) {
      expectAttrValue = true
      continue
    }
    if (code === 32 || code === 9 || code === 10 || code === 12 || code === 13) {
      continue
    }
    if (expectAttrValue && (code === 34 || code === 39)) {
      quote = code
      expectAttrValue = false
      continue
    }
    expectAttrValue = false
  }
  return -1
}

function findRawTextCloseTagEnd(html: string, start: number, lowerTagName: string): number {
  const closeNeedle = `</${lowerTagName}`
  let scan = start
  while (scan < html.length) {
    const candidate = html.indexOf('<', scan)
    if (candidate === -1) return html.length
    const afterName = candidate + closeNeedle.length
    if (
      matchesAsciiIgnoreCase(html, candidate, closeNeedle) &&
      (afterName >= html.length || !isTagNameChar(html.charCodeAt(afterName)))
    ) {
      const closeEnd = html.indexOf('>', afterName)
      return closeEnd === -1 ? html.length : closeEnd + 1
    }
    scan = candidate + 1
  }
  return html.length
}

function popAutoClosedSibling(stack: string[], tagName: string): void {
  const top = stack[stack.length - 1]
  if (!top) return
  if (
    (tagName === 'p' && top === 'p') ||
    (tagName === 'li' && top === 'li') ||
    (tagName === 'option' && top === 'option') ||
    ((tagName === 'dt' || tagName === 'dd') && (top === 'dt' || top === 'dd')) ||
    ((tagName === 'td' || tagName === 'th') && (top === 'td' || top === 'th'))
  ) {
    stack.pop()
    return
  }
  if (tagName === 'tr') {
    while (stack.length > 0) {
      const current = stack[stack.length - 1]
      if (current === 'td' || current === 'th') {
        stack.pop()
      } else if (current === 'tr') {
        stack.pop()
        break
      } else {
        break
      }
    }
  }
}

/**
 * Single-pass O(n) pre-scan that detects pathological HTML nesting before
 * handing untrusted input to `htmlparser2` / `html-to-text`. Because the open
 * tag stack is strictly capped at `maxDepth`, every close-tag lookup is O(1).
 */
function exceedsMaxHtmlNestingDepth(html: string, maxDepth: number): boolean {
  const stack: string[] = []
  let scan = 0

  while (scan < html.length) {
    const lt = html.indexOf('<', scan)
    if (lt === -1 || lt + 1 >= html.length) return false

    const next = html.charCodeAt(lt + 1)

    // Comment or declaration (<!-- ... -->, <!DOCTYPE ...>)
    if (next === 33) {
      if (html.startsWith('<!--', lt)) {
        const end = html.indexOf('-->', lt + 4)
        if (end === -1) return false
        scan = end + 3
        continue
      }
      const end = html.indexOf('>', lt + 2)
      if (end === -1) return false
      scan = end + 1
      continue
    }

    // Processing instruction (<? ... ?>)
    if (next === 63) {
      const end = html.indexOf('>', lt + 2)
      if (end === -1) return false
      scan = end + 1
      continue
    }

    // Closing tag (</tag>)
    if (next === 47) {
      let nameEnd = lt + 2
      if (nameEnd < html.length && isAsciiLetter(html.charCodeAt(nameEnd))) {
        while (nameEnd < html.length && isTagNameChar(html.charCodeAt(nameEnd))) {
          nameEnd++
        }
        const tagName = html.slice(lt + 2, nameEnd).toLowerCase()
        const tagEnd = html.indexOf('>', nameEnd)
        if (tagEnd === -1) return false
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i] === tagName) {
            stack.length = i
            break
          }
        }
        scan = tagEnd + 1
        continue
      }
      scan = lt + 2
      continue
    }

    // Opening tag (<tag ...>)
    if (isAsciiLetter(next)) {
      let nameEnd = lt + 1
      while (nameEnd < html.length && isTagNameChar(html.charCodeAt(nameEnd))) {
        nameEnd++
      }
      const tagName = html.slice(lt + 1, nameEnd).toLowerCase()
      const tagEnd = findTagClose(html, nameEnd)
      if (tagEnd === -1) return false

      if (tagName === 'script' || tagName === 'style') {
        scan = findRawTextCloseTagEnd(html, tagEnd + 1, tagName)
        continue
      }

      const isSelfClosing = html.charCodeAt(tagEnd - 1) === 47
      if (!isSelfClosing && !VOID_HTML_TAGS.has(tagName)) {
        popAutoClosedSibling(stack, tagName)
        stack.push(tagName)
        if (stack.length > maxDepth) return true
      }

      scan = tagEnd + 1
      continue
    }

    scan = lt + 1
  }

  return false
}

function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(
    /&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]{2,8}));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const codePoint = Number.parseInt(hex, 16)
        if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff)) {
          return String.fromCodePoint(codePoint)
        }
        return match
      }
      if (dec !== undefined) {
        const codePoint = Number.parseInt(dec, 10)
        if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff && (codePoint < 0xd800 || codePoint > 0xdfff)) {
          return String.fromCodePoint(codePoint)
        }
        return match
      }
      if (named !== undefined) {
        const resolved = NAMED_HTML_ENTITIES[named.toLowerCase()]
        if (resolved !== undefined) return resolved
      }
      return match
    },
  )
}

/**
 * Linear O(n) fallback extractor for pathological deeply nested HTML.
 * Never builds a DOM tree, never recurses, and strips `<script>`, `<style>`,
 * comments, and declarations in a single pass.
 */
function extractPlainTextLinear(html: string): string {
  const chunks: string[] = []
  let cursor = 0

  while (cursor < html.length) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) {
      chunks.push(html.slice(cursor))
      break
    }

    if (lt > cursor) {
      chunks.push(html.slice(cursor, lt))
    }

    if (lt + 1 >= html.length) {
      chunks.push('<')
      break
    }

    const next = html.charCodeAt(lt + 1)

    if (next === 33) {
      if (html.startsWith('<!--', lt)) {
        const end = html.indexOf('-->', lt + 4)
        cursor = end === -1 ? html.length : end + 3
        continue
      }
      const end = html.indexOf('>', lt + 2)
      cursor = end === -1 ? html.length : end + 1
      continue
    }

    if (next === 63) {
      const end = html.indexOf('>', lt + 2)
      cursor = end === -1 ? html.length : end + 1
      continue
    }

    if (next === 47) {
      let nameEnd = lt + 2
      if (nameEnd < html.length && isAsciiLetter(html.charCodeAt(nameEnd))) {
        while (nameEnd < html.length && isTagNameChar(html.charCodeAt(nameEnd))) {
          nameEnd++
        }
        const tagName = html.slice(lt + 2, nameEnd).toLowerCase()
        const tagEnd = html.indexOf('>', nameEnd)
        if (BLOCK_HTML_TAGS.has(tagName)) {
          chunks.push('\n')
        }
        cursor = tagEnd === -1 ? html.length : tagEnd + 1
        continue
      }
      chunks.push('<')
      cursor = lt + 1
      continue
    }

    if (isAsciiLetter(next)) {
      let nameEnd = lt + 1
      while (nameEnd < html.length && isTagNameChar(html.charCodeAt(nameEnd))) {
        nameEnd++
      }
      const tagName = html.slice(lt + 1, nameEnd).toLowerCase()
      const tagEnd = findTagClose(html, nameEnd)
      if (tagEnd === -1) {
        cursor = html.length
        break
      }

      if (tagName === 'script' || tagName === 'style') {
        cursor = findRawTextCloseTagEnd(html, tagEnd + 1, tagName)
        continue
      }

      if (BLOCK_HTML_TAGS.has(tagName)) {
        chunks.push('\n')
      } else if (tagName === 'td' || tagName === 'th') {
        chunks.push(' ')
      }

      cursor = tagEnd + 1
      continue
    }

    chunks.push('<')
    cursor = lt + 1
  }

  return decodeHtmlEntities(chunks.join(''))
}

export function htmlToPlainText(html: string): string {
  if (!html) return ''
  const converted = exceedsMaxHtmlNestingDepth(html, MAX_HTML_NESTING_DEPTH)
    ? extractPlainTextLinear(html)
    : convert(html, {
        wordwrap: false,
        preserveNewlines: true,
        limits: {
          maxDepth: MAX_HTML_NESTING_DEPTH,
        },
        selectors: [
          { selector: 'script', format: 'skip' },
          { selector: 'style', format: 'skip' },
        ],
      })

  return converted
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
