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

const INDENT_AMPLIFYING_TAGS = new Set(['blockquote', 'ul', 'ol'])

// Mirrors htmlparser2's special raw-text elements (including its legacy
// stateBeforeSpecialS/T quirks) so tags inside raw-text bodies do not affect
// nesting depth.
const RAW_TEXT_CLOSE_TAG = new Map<string, string>([
  ['script', 'script'],
  ['style', 'style'],
  ['title', 'title'],
  ['textarea', 'textarea'],
  ['xmp', 'xmp'],
  ['tmp', 'xmp'],
  ['xitle', 'title'],
  ['xextarea', 'textarea'],
])

const SKIP_TEXT_ELEMENTS = new Set(['script', 'style', 'noscript'])

const PARAGRAPH_BREAK_TAGS = new Set([
  'p',
  'div',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'pre',
  'hr',
  'section',
  'article',
  'header',
  'footer',
  'table',
  'ul',
  'ol',
])

const LINE_BREAK_TAGS = new Set(['br', 'li', 'tr', 'dt', 'dd'])

const P_ONLY = new Set(['p'])
const FORM_TAGS = new Set(['input', 'option', 'optgroup', 'select', 'button', 'datalist', 'textarea'])
const TABLE_SECTIONS = new Set(['thead', 'tbody'])
const DD_DT = new Set(['dd', 'dt'])
const RT_RP = new Set(['rt', 'rp'])

// Mirrors htmlparser2's HTML-mode openImpliesClose rules so flat unclosed
// tags like `<p>a<p>b<p>c...` unwind the stack instead of falsely tripping the
// nesting limit.
const OPEN_IMPLIES_CLOSE = new Map<string, ReadonlySet<string>>([
  ['tr', new Set(['tr', 'th', 'td'])],
  ['th', new Set(['th'])],
  ['td', new Set(['thead', 'th', 'td'])],
  ['body', new Set(['head', 'link', 'script'])],
  ['li', new Set(['li'])],
  ['p', P_ONLY],
  ['h1', P_ONLY],
  ['h2', P_ONLY],
  ['h3', P_ONLY],
  ['h4', P_ONLY],
  ['h5', P_ONLY],
  ['h6', P_ONLY],
  ['select', FORM_TAGS],
  ['input', FORM_TAGS],
  ['output', FORM_TAGS],
  ['button', FORM_TAGS],
  ['datalist', FORM_TAGS],
  ['textarea', FORM_TAGS],
  ['option', new Set(['option'])],
  ['optgroup', new Set(['optgroup', 'option'])],
  ['dd', DD_DT],
  ['dt', DD_DT],
  ['address', P_ONLY],
  ['article', P_ONLY],
  ['aside', P_ONLY],
  ['blockquote', P_ONLY],
  ['details', P_ONLY],
  ['div', P_ONLY],
  ['dl', P_ONLY],
  ['fieldset', P_ONLY],
  ['figcaption', P_ONLY],
  ['figure', P_ONLY],
  ['footer', P_ONLY],
  ['form', P_ONLY],
  ['header', P_ONLY],
  ['hr', P_ONLY],
  ['main', P_ONLY],
  ['nav', P_ONLY],
  ['ol', P_ONLY],
  ['pre', P_ONLY],
  ['section', P_ONLY],
  ['table', P_ONLY],
  ['ul', P_ONLY],
  ['rt', RT_RP],
  ['rp', RT_RP],
  ['tbody', TABLE_SECTIONS],
  ['tfoot', TABLE_SECTIONS],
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

const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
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

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13
}

function isEndOfTagSection(code: number): boolean {
  return code === 47 || code === 62 || isWhitespaceCode(code)
}

function isEndOfClosingTagName(code: number): boolean {
  return code === 62 || isWhitespaceCode(code)
}

function findTagEnd(html: string, start: number): { end: number; selfClosing: boolean } {
  // Mirrors htmlparser2's attribute tokenizer state machine so stray quotes
  // outside an attribute value (e.g. `<span x'>` or `<div ">`) cannot swallow
  // `>` and hide nested tags from the pre-scanner.
  type AttrState =
    | 'beforeName'
    | 'inName'
    | 'afterName'
    | 'beforeValue'
    | 'inDoubleQuote'
    | 'inSingleQuote'
    | 'inUnquoted'

  let state: AttrState = 'beforeName'
  let selfClosing = false
  let i = start
  const len = html.length

  while (i < len) {
    const code = html.charCodeAt(i)
    switch (state) {
      case 'beforeName':
        if (code === 62) return { end: i, selfClosing }
        if (code === 47) {
          selfClosing = true
        } else if (!isWhitespaceCode(code)) {
          selfClosing = false
          state = 'inName'
        }
        break
      case 'inName':
        if (code === 62) return { end: i, selfClosing: false }
        if (code === 61) {
          state = 'beforeValue'
        } else if (code === 47) {
          selfClosing = true
          state = 'beforeName'
        } else if (isWhitespaceCode(code)) {
          state = 'afterName'
        }
        break
      case 'afterName':
        if (code === 62) return { end: i, selfClosing: false }
        if (code === 61) {
          state = 'beforeValue'
        } else if (code === 47) {
          selfClosing = true
          state = 'beforeName'
        } else if (!isWhitespaceCode(code)) {
          selfClosing = false
          state = 'inName'
        }
        break
      case 'beforeValue':
        if (code === 62) return { end: i, selfClosing: false }
        if (code === 34) {
          state = 'inDoubleQuote'
        } else if (code === 39) {
          state = 'inSingleQuote'
        } else if (!isWhitespaceCode(code)) {
          state = 'inUnquoted'
        }
        break
      case 'inDoubleQuote':
        if (code === 34) state = 'beforeName'
        break
      case 'inSingleQuote':
        if (code === 39) state = 'beforeName'
        break
      case 'inUnquoted':
        if (code === 62) return { end: i, selfClosing: false }
        if (isWhitespaceCode(code)) state = 'beforeName'
        break
    }
    i += 1
  }
  return { end: len, selfClosing: false }
}

function findHtmlCommentEnd(html: string, lt: number): number {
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

function findRawTextClose(html: string, start: number, closeTagLower: string): number {
  const len = html.length
  const tagLen = closeTagLower.length
  let pos = start
  while (pos < len) {
    const lt = html.indexOf('<', pos)
    if (lt === -1) return len
    if (lt + 2 + tagLen <= len && html.charCodeAt(lt + 1) === 47) {
      let matched = true
      for (let j = 0; j < tagLen; j += 1) {
        let c = html.charCodeAt(lt + 2 + j)
        if (c >= 65 && c <= 90) c += 32
        if (c !== closeTagLower.charCodeAt(j)) {
          matched = false
          break
        }
      }
      if (matched) {
        const after = lt + 2 + tagLen
        if (after >= len || isWhitespaceCode(html.charCodeAt(after)) || html.charCodeAt(after) === 62 || html.charCodeAt(after) === 47) {
          const gt = html.indexOf('>', after)
          return gt === -1 ? len : gt + 1
        }
      }
    }
    pos = lt + 1
  }
  return len
}

function isInForeignContext(stack: string[]): boolean {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const tag = stack[i]
    if (FOREIGN_CONTEXT_ELEMENTS.has(tag)) return true
    if (HTML_INTEGRATION_ELEMENTS.has(tag)) return false
  }
  return false
}

function exceedsHtmlConversionBounds(
  html: string,
  maxDepth: number,
  maxIndentDepth: number,
  maxIndentAmplificationBytes: number,
): boolean {
  const stack: string[] = []
  let indentDepth = 0
  let maxObservedIndentDepth = 0
  let i = 0
  const len = html.length

  const popTop = (): void => {
    const popped = stack.pop()
    if (popped && INDENT_AMPLIFYING_TAGS.has(popped)) {
      indentDepth -= 1
    }
  }

  while (i < len) {
    const lt = html.indexOf('<', i)
    if (lt === -1) break
    if (lt + 1 >= len) break

    const next = html.charCodeAt(lt + 1)

    // Comment or declaration: <!-- ... -->, <!DOCTYPE ...>, <![CDATA[...]]>
    if (next === 33) {
      if (html.startsWith('<!--', lt)) {
        i = findHtmlCommentEnd(html, lt)
      } else if (html.startsWith('<![CDATA[', lt)) {
        const close = html.indexOf(']]>', lt + 9)
        i = close === -1 ? len : close + 3
      } else {
        const close = html.indexOf('>', lt + 2)
        i = close === -1 ? len : close + 1
      }
      continue
    }

    // Processing instruction: <? ... ?>
    if (next === 63) {
      const close = html.indexOf('>', lt + 2)
      i = close === -1 ? len : close + 1
      continue
    }

    // Closing tag: </name...>
    if (next === 47) {
      let nameStart = lt + 2
      if (nameStart >= len || !isAsciiAlpha(html.charCodeAt(nameStart))) {
        const close = html.indexOf('>', nameStart)
        i = close === -1 ? len : close + 1
        continue
      }
      let nameEnd = nameStart + 1
      while (nameEnd < len && !isEndOfClosingTagName(html.charCodeAt(nameEnd))) nameEnd += 1
      const tagName = html.slice(nameStart, nameEnd).toLowerCase()
      const close = html.indexOf('>', nameEnd)
      i = close === -1 ? len : close + 1

      for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
        if (stack[idx] === tagName) {
          while (stack.length > idx) popTop()
          break
        }
      }
      continue
    }

    // Opening tag: <name ...>
    if (!isAsciiAlpha(next)) {
      i = lt + 1
      continue
    }

    let nameEnd = lt + 2
    while (nameEnd < len && !isEndOfTagSection(html.charCodeAt(nameEnd))) nameEnd += 1
    const tagName = html.slice(lt + 1, nameEnd).toLowerCase()
    const { end, selfClosing } = findTagEnd(html, nameEnd)
    i = end < len ? end + 1 : len

    const foreign = isInForeignContext(stack)
    if (!foreign) {
      const implied = OPEN_IMPLIES_CLOSE.get(tagName)
      if (implied) {
        while (stack.length > 0 && implied.has(stack[stack.length - 1])) {
          popTop()
        }
      }
    }

    const rawClose = RAW_TEXT_CLOSE_TAG.get(tagName)
    if (rawClose && !selfClosing) {
      i = findRawTextClose(html, i, rawClose)
      continue
    }

    if (VOID_HTML_TAGS.has(tagName) || (foreign && selfClosing)) {
      continue
    }

    stack.push(tagName)
    if (INDENT_AMPLIFYING_TAGS.has(tagName)) {
      indentDepth += 1
      if (indentDepth > maxObservedIndentDepth) {
        maxObservedIndentDepth = indentDepth
      }
    }

    if (stack.length > maxDepth) return true
    if (indentDepth > maxIndentDepth) return true
    if (maxObservedIndentDepth > 1 && maxObservedIndentDepth * len > maxIndentAmplificationBytes) {
      return true
    }
  }

  return false
}

function decodeHtmlEntitiesOnce(input: string): string {
  if (!input.includes('&')) return input
  return input.replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]{2,10}));/g, (match, hex?: string, dec?: string, named?: string) => {
    if (named) {
      return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match
    }
    const codePoint = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? '', 10)
    if (
      !Number.isFinite(codePoint) ||
      codePoint <= 0 ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      return match
    }
    return String.fromCodePoint(codePoint)
  })
}

function normalizePlainText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Single-pass O(n) HTML-to-plain-text fallback used when an untrusted document
 * exceeds safe nesting depth or prefix-amplification bounds. Never recurses and
 * never amplifies output size proportional to tag nesting depth.
 */
function convertHtmlLinear(html: string): string {
  const chunks: string[] = []
  let i = 0
  const len = html.length

  while (i < len) {
    const lt = html.indexOf('<', i)
    if (lt === -1) {
      if (i < len) chunks.push(html.slice(i))
      break
    }
    if (lt > i) {
      chunks.push(html.slice(i, lt))
    }
    if (lt + 1 >= len) {
      chunks.push('<')
      break
    }

    const next = html.charCodeAt(lt + 1)

    // Comment or declaration
    if (next === 33) {
      if (html.startsWith('<!--', lt)) {
        i = findHtmlCommentEnd(html, lt)
      } else if (html.startsWith('<![CDATA[', lt)) {
        const close = html.indexOf(']]>', lt + 9)
        if (close === -1) {
          chunks.push(html.slice(lt + 9))
          i = len
        } else {
          chunks.push(html.slice(lt + 9, close))
          i = close + 3
        }
      } else {
        const close = html.indexOf('>', lt + 2)
        i = close === -1 ? len : close + 1
      }
      continue
    }

    // Processing instruction
    if (next === 63) {
      const close = html.indexOf('>', lt + 2)
      i = close === -1 ? len : close + 1
      continue
    }

    // Closing tag
    if (next === 47) {
      const nameStart = lt + 2
      if (nameStart >= len || !isAsciiAlpha(html.charCodeAt(nameStart))) {
        const close = html.indexOf('>', nameStart)
        i = close === -1 ? len : close + 1
        continue
      }
      let nameEnd = nameStart + 1
      while (nameEnd < len && !isEndOfClosingTagName(html.charCodeAt(nameEnd))) nameEnd += 1
      const tagName = html.slice(nameStart, nameEnd).toLowerCase()
      const close = html.indexOf('>', nameEnd)
      i = close === -1 ? len : close + 1
      if (PARAGRAPH_BREAK_TAGS.has(tagName)) {
        chunks.push('\n\n')
      } else if (LINE_BREAK_TAGS.has(tagName)) {
        chunks.push('\n')
      }
      continue
    }

    // Not a tag — keep literal '<'
    if (!isAsciiAlpha(next)) {
      chunks.push('<')
      i = lt + 1
      continue
    }

    let nameEnd = lt + 2
    while (nameEnd < len && !isEndOfTagSection(html.charCodeAt(nameEnd))) nameEnd += 1
    const tagName = html.slice(lt + 1, nameEnd).toLowerCase()
    const { end, selfClosing } = findTagEnd(html, nameEnd)
    i = end < len ? end + 1 : len

    if (SKIP_TEXT_ELEMENTS.has(tagName) && !selfClosing) {
      i = findRawTextClose(html, i, tagName)
      chunks.push(' ')
      continue
    }

    if (tagName === 'br' || tagName === 'hr') {
      chunks.push('\n')
    } else if (PARAGRAPH_BREAK_TAGS.has(tagName)) {
      chunks.push('\n\n')
    } else if (LINE_BREAK_TAGS.has(tagName)) {
      chunks.push('\n')
    }
  }

  return normalizePlainText(decodeHtmlEntitiesOnce(chunks.join('')))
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

  if (exceedsHtmlConversionBounds(bounded, maxDepth, maxIndentDepth, maxIndentAmplificationBytes)) {
    return convertHtmlLinear(bounded)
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
    return convertHtmlLinear(bounded)
  }
}
