import { convert } from 'html-to-text'

export const DEFAULT_MAX_HTML_DEPTH = 128
export const DEFAULT_MAX_HTML_INDENT_DEPTH = 16
export const DEFAULT_MAX_HTML_INDENT_AMPLIFICATION_BYTES = 2 * 1024 * 1024

export interface HtmlToPlainTextOptions {
  /**
   * Optional upper bound (UTF-16 code units) on HTML input converted.
   * When omitted, the full string is scanned (still guarded by nesting and
   * amplification caps).
   */
  maxInputChars?: number
  /**
   * Maximum total element nesting depth passed to `html-to-text` before
   * falling back to the O(n) linear extractor (default: 128).
   */
  maxDepth?: number
  /**
   * Maximum nesting depth of prefix-amplifying containers (`blockquote`, `ul`,
   * `ol`) passed to `html-to-text` before falling back to the O(n) linear
   * extractor (default: 16).
   */
  maxIndentDepth?: number
  /**
   * Upper bound on `maxObservedIndentDepth * input.length` when
   * `maxObservedIndentDepth > 1`, guarding against `O(depth * lines)` output
   * expansion in `html-to-text` on large multi-line quoted/list emails
   * (default: 2 MiB).
   */
  maxIndentAmplificationBytes?: number
}

const INDENT_AMPLIFYING_TAGS = new Set(['blockquote', 'ul', 'ol'])

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'basefont',
  'br',
  'col',
  'command',
  'embed',
  'frame',
  'hr',
  'img',
  'input',
  'isindex',
  'keygen',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

// Mirrors htmlparser2 Tokenizer.stateBeforeSpecialS/stateBeforeSpecialT, where
// `<tmp>`, `<xitle>`, and `<xextarea>` also enter raw-text mode for `</xmp>`,
// `</title>`, and `</textarea>` respectively.
const SPECIAL_RAW_TEXT_CLOSE_TAG = new Map<string, string>([
  ['script', 'script'],
  ['style', 'style'],
  ['title', 'title'],
  ['textarea', 'textarea'],
  ['xmp', 'xmp'],
  ['tmp', 'xmp'],
  ['xitle', 'title'],
  ['xextarea', 'textarea'],
])

const FOREIGN_CONTEXT_ELEMENTS = new Set(['math', 'svg'])
const HTML_INTEGRATION_ELEMENTS = new Set([
  'mi',
  'mo',
  'mn',
  'ms',
  'mtext',
  'annotation-xml',
  'foreignobject',
  'desc',
  'title',
])

const FORM_HTML_TAGS = new Set([
  'input',
  'option',
  'optgroup',
  'select',
  'button',
  'datalist',
  'textarea',
])
const P_HTML_TAG = new Set(['p'])
const TABLE_SECTION_HTML_TAGS = new Set(['thead', 'tbody'])
const DDT_HTML_TAGS = new Set(['dd', 'dt'])
const RTP_HTML_TAGS = new Set(['rt', 'rp'])

// Mirrors htmlparser2's HTML-mode openImpliesClose table so the depth pre-scan
// matches the downstream parser's stack unwinding.
const OPEN_IMPLIES_CLOSE = new Map<string, ReadonlySet<string>>([
  ['tr', new Set(['tr', 'th', 'td'])],
  ['th', new Set(['th'])],
  ['td', new Set(['thead', 'th', 'td'])],
  ['body', new Set(['head', 'link', 'script'])],
  ['li', new Set(['li'])],
  ['p', P_HTML_TAG],
  ['h1', P_HTML_TAG],
  ['h2', P_HTML_TAG],
  ['h3', P_HTML_TAG],
  ['h4', P_HTML_TAG],
  ['h5', P_HTML_TAG],
  ['h6', P_HTML_TAG],
  ['select', FORM_HTML_TAGS],
  ['input', FORM_HTML_TAGS],
  ['output', FORM_HTML_TAGS],
  ['button', FORM_HTML_TAGS],
  ['datalist', FORM_HTML_TAGS],
  ['textarea', FORM_HTML_TAGS],
  ['option', new Set(['option'])],
  ['optgroup', new Set(['optgroup', 'option'])],
  ['dd', DDT_HTML_TAGS],
  ['dt', DDT_HTML_TAGS],
  ['address', P_HTML_TAG],
  ['article', P_HTML_TAG],
  ['aside', P_HTML_TAG],
  ['blockquote', P_HTML_TAG],
  ['details', P_HTML_TAG],
  ['div', P_HTML_TAG],
  ['dl', P_HTML_TAG],
  ['fieldset', P_HTML_TAG],
  ['figcaption', P_HTML_TAG],
  ['figure', P_HTML_TAG],
  ['footer', P_HTML_TAG],
  ['form', P_HTML_TAG],
  ['header', P_HTML_TAG],
  ['hr', P_HTML_TAG],
  ['main', P_HTML_TAG],
  ['nav', P_HTML_TAG],
  ['ol', P_HTML_TAG],
  ['pre', P_HTML_TAG],
  ['section', P_HTML_TAG],
  ['table', P_HTML_TAG],
  ['ul', P_HTML_TAG],
  ['rt', RTP_HTML_TAGS],
  ['rp', RTP_HTML_TAGS],
  ['tbody', TABLE_SECTION_HTML_TAGS],
  ['tfoot', TABLE_SECTION_HTML_TAGS],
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
  nbsp: '\u00a0',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  hellip: '\u2026',
  bull: '\u2022',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  cent: '\u00a2',
  times: '\u00d7',
  divide: '\u00f7',
  laquo: '\u00ab',
  raquo: '\u00bb',
}

const ATTR_BEFORE_NAME = 0
const ATTR_IN_SELF_CLOSING = 1
const ATTR_IN_NAME = 2
const ATTR_AFTER_NAME = 3
const ATTR_BEFORE_VALUE = 4
const ATTR_IN_VALUE_DQ = 5
const ATTR_IN_VALUE_SQ = 6
const ATTR_IN_VALUE_NQ = 7

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isHtmlWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13
}

function isEndOfTagSection(code: number): boolean {
  return code === 47 || code === 62 || isHtmlWhitespace(code)
}

function isClosingTagNameEnd(code: number): boolean {
  return code === 62 || isHtmlWhitespace(code)
}

function findCommentEnd(html: string, lt: number): number {
  const len = html.length
  const afterOpen = lt + 4
  // HTML5 abrupt-closing-of-empty-comment: `<!-->` and `<!--->`
  if (afterOpen < len && html.charCodeAt(afterOpen) === 62) return afterOpen + 1
  if (afterOpen + 1 < len && html.charCodeAt(afterOpen) === 45 && html.charCodeAt(afterOpen + 1) === 62) {
    return afterOpen + 2
  }
  let pos = afterOpen
  while (pos < len) {
    const dash = html.indexOf('--', pos)
    if (dash === -1) return len
    const next = dash + 2
    if (next < len && html.charCodeAt(next) === 62) return next + 1
    if (next + 1 < len && html.charCodeAt(next) === 33 && html.charCodeAt(next + 1) === 62) return next + 2
    pos = dash + 1
  }
  return len
}

function findCdataEnd(html: string, cdataStart: number): number {
  const end = html.indexOf(']]>', cdataStart + 9)
  return end === -1 ? html.length : end + 3
}

function findBangMarkupEnd(html: string, lt: number): number {
  if (lt + 2 >= html.length) return html.length
  const afterBang = html.charCodeAt(lt + 2)
  if (afterBang === 45) {
    if (lt + 3 >= html.length) return html.length
    if (html.charCodeAt(lt + 3) === 45) {
      return findCommentEnd(html, lt)
    }
    // Matches htmlparser2 Tokenizer.stateBeforeComment: consumes the character
    // after `<!-` and enters InDeclaration without terminating on `>` at `lt + 3`.
    const end = html.indexOf('>', lt + 4)
    return end === -1 ? html.length : end + 1
  }
  if (afterBang === 91 && html.startsWith('<![CDATA[', lt)) {
    return findCdataEnd(html, lt)
  }
  // Matches htmlparser2 Tokenizer.stateBeforeDeclaration: consumes the character
  // after `<!` (unless `[` enters CDATASequence, where mismatch reconsumes `>` at `lt + 3`).
  const end = html.indexOf('>', lt + 3)
  return end === -1 ? html.length : end + 1
}

function scanOpeningTagEnd(
  html: string,
  start: number,
): { tagEnd: number; isSelfClosing: boolean } {
  let state = ATTR_BEFORE_NAME
  for (let index = start; index < html.length; index++) {
    const code = html.charCodeAt(index)
    switch (state) {
      case ATTR_BEFORE_NAME: {
        if (code === 62) {
          return { tagEnd: index, isSelfClosing: false }
        }
        if (code === 47) {
          state = ATTR_IN_SELF_CLOSING
        } else if (!isHtmlWhitespace(code)) {
          state = ATTR_IN_NAME
        }
        break
      }
      case ATTR_IN_SELF_CLOSING: {
        if (code === 62) {
          return { tagEnd: index, isSelfClosing: true }
        }
        if (!isHtmlWhitespace(code)) {
          state = ATTR_BEFORE_NAME
          index--
        }
        break
      }
      case ATTR_IN_NAME: {
        if (code === 61 || isEndOfTagSection(code)) {
          state = ATTR_AFTER_NAME
          index--
        }
        break
      }
      case ATTR_AFTER_NAME: {
        if (code === 61) {
          state = ATTR_BEFORE_VALUE
        } else if (code === 47 || code === 62) {
          state = ATTR_BEFORE_NAME
          index--
        } else if (!isHtmlWhitespace(code)) {
          state = ATTR_IN_NAME
        }
        break
      }
      case ATTR_BEFORE_VALUE: {
        if (code === 34) {
          state = ATTR_IN_VALUE_DQ
        } else if (code === 39) {
          state = ATTR_IN_VALUE_SQ
        } else if (!isHtmlWhitespace(code)) {
          state = ATTR_IN_VALUE_NQ
          index--
        }
        break
      }
      case ATTR_IN_VALUE_DQ: {
        if (code === 34) {
          state = ATTR_BEFORE_NAME
        }
        break
      }
      case ATTR_IN_VALUE_SQ: {
        if (code === 39) {
          state = ATTR_BEFORE_NAME
        }
        break
      }
      case ATTR_IN_VALUE_NQ: {
        if (code === 62 || isHtmlWhitespace(code)) {
          state = ATTR_BEFORE_NAME
          index--
        }
        break
      }
    }
  }
  return { tagEnd: -1, isSelfClosing: false }
}

function findSpecialCloseTagEnd(
  html: string,
  start: number,
  lowerTagName: string,
): { found: boolean; closeStart: number; nextIndex: number } {
  const closeNeedle = `</${lowerTagName}`
  const needleLength = closeNeedle.length
  const isTitle = lowerTagName === 'title'
  let seqIdx = 0

  for (let index = start; index < html.length; index++) {
    const code = html.charCodeAt(index)
    if (seqIdx === needleLength) {
      if (isClosingTagNameEnd(code)) {
        const closeEnd = code === 62 ? index : html.indexOf('>', index)
        return {
          found: true,
          closeStart: index - needleLength,
          nextIndex: closeEnd === -1 ? html.length : closeEnd + 1,
        }
      }
      seqIdx = 0
    }

    if ((code | 0x20) === closeNeedle.charCodeAt(seqIdx)) {
      seqIdx++
    } else if (seqIdx === 0) {
      if (!isTitle) {
        const nextLt = html.indexOf('<', index + 1)
        if (nextLt === -1) return { found: false, closeStart: html.length, nextIndex: html.length }
        index = nextLt
        seqIdx = 1
      }
    } else {
      seqIdx = code === 60 ? 1 : 0
    }
  }

  return { found: false, closeStart: html.length, nextIndex: html.length }
}

function popMatchingTag(stack: string[], tagName: string): boolean {
  for (let index = stack.length - 1; index >= 0; index--) {
    if (stack[index] === tagName) {
      stack.length = index
      return true
    }
  }
  return false
}

/**
 * Single-pass O(n) pre-scan that detects pathological HTML nesting before
 * handing untrusted input to `htmlparser2` / `html-to-text`. Tokenization
 * follows `htmlparser2`'s HTML-mode rules (`recognizeSelfClosing: false`,
 * whitespace/`>`-delimited closing names, short comments, and attribute states)
 * so the pre-scan cannot underestimate downstream stack depth. Because the open
 * tag stack is strictly capped at `maxDepth`, every close-tag lookup is O(1).
 */
function exceedsMaxHtmlNestingDepth(
  html: string,
  maxDepth: number,
  maxIndentDepth: number,
  maxIndentAmplificationBytes: number,
): boolean {
  const stack: string[] = []
  const foreignContext: boolean[] = [false]
  let scan = 0

  while (scan < html.length) {
    const lt = html.indexOf('<', scan)
    if (lt === -1 || lt + 1 >= html.length) return false

    const next = html.charCodeAt(lt + 1)

    if (next === 33) {
      scan = findBangMarkupEnd(html, lt)
      continue
    }

    if (next === 63) {
      const end = html.indexOf('>', lt + 2)
      if (end === -1) return false
      scan = end + 1
      continue
    }

    if (next === 47) {
      let nameStart = lt + 2
      while (nameStart < html.length && isHtmlWhitespace(html.charCodeAt(nameStart))) {
        nameStart++
      }
      if (nameStart >= html.length) return false
      const first = html.charCodeAt(nameStart)
      if (first === 62) {
        scan = nameStart + 1
        continue
      }
      if (isAsciiLetter(first)) {
        let nameEnd = nameStart + 1
        while (nameEnd < html.length && !isClosingTagNameEnd(html.charCodeAt(nameEnd))) {
          nameEnd++
        }
        if (nameEnd >= html.length) return false
        const tagName = html.slice(nameStart, nameEnd).toLowerCase()
        if (FOREIGN_CONTEXT_ELEMENTS.has(tagName) || HTML_INTEGRATION_ELEMENTS.has(tagName)) {
          foreignContext.pop()
        }
        if (!VOID_HTML_TAGS.has(tagName)) {
          const closed = popMatchingTag(stack, tagName)
          if (!closed && tagName === 'p' && stack.length + 1 > maxDepth) {
            return true
          }
        }
        const tagEnd = html.charCodeAt(nameEnd) === 62 ? nameEnd : html.indexOf('>', nameEnd)
        if (tagEnd === -1) return false
        scan = tagEnd + 1
        continue
      }
      const end = html.indexOf('>', nameStart)
      if (end === -1) return false
      scan = end + 1
      continue
    }

    if (isAsciiLetter(next)) {
      let nameEnd = lt + 2
      while (nameEnd < html.length && !isEndOfTagSection(html.charCodeAt(nameEnd))) {
        nameEnd++
      }
      if (nameEnd >= html.length) return false
      const tagName = html.slice(lt + 1, nameEnd).toLowerCase()

      const impliesClose = OPEN_IMPLIES_CLOSE.get(tagName)
      if (impliesClose) {
        while (stack.length > 0 && impliesClose.has(stack[stack.length - 1])) {
          stack.pop()
        }
      }

      if (!VOID_HTML_TAGS.has(tagName)) {
        stack.push(tagName)
        if (stack.length > maxDepth) return true
        const indentDepth = stack.reduce((depth, tag) => depth + (INDENT_AMPLIFYING_TAGS.has(tag) ? 1 : 0), 0)
        if (indentDepth > maxIndentDepth) return true
        if (indentDepth > 1 && indentDepth * html.length > maxIndentAmplificationBytes) return true
        if (FOREIGN_CONTEXT_ELEMENTS.has(tagName)) {
          foreignContext.push(true)
          if (foreignContext.length > maxDepth) return true
        } else if (HTML_INTEGRATION_ELEMENTS.has(tagName)) {
          foreignContext.push(false)
          if (foreignContext.length > maxDepth) return true
        }
      }

      const { tagEnd, isSelfClosing } = scanOpeningTagEnd(html, nameEnd)
      if (tagEnd === -1) return false

      if (isSelfClosing) {
        if (foreignContext[foreignContext.length - 1] && stack[stack.length - 1] === tagName) {
          stack.pop()
        }
        scan = tagEnd + 1
        continue
      }

      const specialCloseTag = SPECIAL_RAW_TEXT_CLOSE_TAG.get(tagName)
      if (specialCloseTag) {
        const closeResult = findSpecialCloseTagEnd(html, tagEnd + 1, specialCloseTag)
        if (closeResult.found) {
          if (FOREIGN_CONTEXT_ELEMENTS.has(specialCloseTag) || HTML_INTEGRATION_ELEMENTS.has(specialCloseTag)) {
            foreignContext.pop()
          }
          popMatchingTag(stack, specialCloseTag)
        }
        scan = closeResult.nextIndex
        continue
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
      cursor = findBangMarkupEnd(html, lt)
      continue
    }

    if (next === 63) {
      const end = html.indexOf('>', lt + 2)
      cursor = end === -1 ? html.length : end + 1
      continue
    }

    if (next === 47) {
      let nameStart = lt + 2
      while (nameStart < html.length && isHtmlWhitespace(html.charCodeAt(nameStart))) {
        nameStart++
      }
      if (nameStart >= html.length) {
        cursor = html.length
        break
      }
      const first = html.charCodeAt(nameStart)
      if (first === 62) {
        cursor = nameStart + 1
        continue
      }
      if (isAsciiLetter(first)) {
        let nameEnd = nameStart + 1
        while (nameEnd < html.length && !isClosingTagNameEnd(html.charCodeAt(nameEnd))) {
          nameEnd++
        }
        const tagName = html.slice(nameStart, nameEnd).toLowerCase()
        const tagEnd = nameEnd < html.length && html.charCodeAt(nameEnd) === 62
          ? nameEnd
          : html.indexOf('>', nameEnd)
        if (BLOCK_HTML_TAGS.has(tagName)) {
          chunks.push('\n')
        }
        cursor = tagEnd === -1 ? html.length : tagEnd + 1
        continue
      }
      const end = html.indexOf('>', nameStart)
      cursor = end === -1 ? html.length : end + 1
      continue
    }

    if (isAsciiLetter(next)) {
      let nameEnd = lt + 2
      while (nameEnd < html.length && !isEndOfTagSection(html.charCodeAt(nameEnd))) {
        nameEnd++
      }
      if (nameEnd >= html.length) {
        cursor = html.length
        break
      }
      const tagName = html.slice(lt + 1, nameEnd).toLowerCase()
      const { tagEnd, isSelfClosing } = scanOpeningTagEnd(html, nameEnd)
      if (tagEnd === -1) {
        cursor = html.length
        break
      }

      const specialCloseTag = !isSelfClosing ? SPECIAL_RAW_TEXT_CLOSE_TAG.get(tagName) : undefined
      if (specialCloseTag) {
        const closeResult = findSpecialCloseTagEnd(html, tagEnd + 1, specialCloseTag)
        if (tagName !== 'script' && tagName !== 'style' && closeResult.closeStart > tagEnd + 1) {
          chunks.push(html.slice(tagEnd + 1, closeResult.closeStart))
        }
        cursor = closeResult.nextIndex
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

function normalizePlainText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function htmlToPlainText(html: string, options?: HtmlToPlainTextOptions): string {
  if (!html) return ''
  const bounded =
    typeof options?.maxInputChars === 'number' && options.maxInputChars > 0 && html.length > options.maxInputChars
      ? html.slice(0, options.maxInputChars)
      : html
  const maxDepth =
    typeof options?.maxDepth === 'number' && options.maxDepth > 0 ? options.maxDepth : DEFAULT_MAX_HTML_DEPTH
  const maxIndentDepth =
    typeof options?.maxIndentDepth === 'number' && options.maxIndentDepth > 0
      ? options.maxIndentDepth
      : DEFAULT_MAX_HTML_INDENT_DEPTH
  const maxIndentAmplificationBytes =
    typeof options?.maxIndentAmplificationBytes === 'number' && options.maxIndentAmplificationBytes > 0
      ? options.maxIndentAmplificationBytes
      : DEFAULT_MAX_HTML_INDENT_AMPLIFICATION_BYTES

  if (exceedsMaxHtmlNestingDepth(bounded, maxDepth, maxIndentDepth, maxIndentAmplificationBytes)) {
    return normalizePlainText(extractPlainTextLinear(bounded))
  }

  try {
    return normalizePlainText(
      convert(bounded, {
        wordwrap: false,
        preserveNewlines: true,
        limits: { maxDepth },
        selectors: [
          { selector: 'script', format: 'skip' },
          { selector: 'style', format: 'skip' },
        ],
      }),
    )
  } catch {
    return normalizePlainText(extractPlainTextLinear(bounded))
  }
}
