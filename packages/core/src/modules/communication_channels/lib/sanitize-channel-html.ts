import sanitizeHtml from 'sanitize-html'
import { truncateInboundEmailHtml } from './inbound-html-bounds'

/**
 * HTML sanitizer for channel-supplied payloads (email MIME, Slack rich-text, future channel types).
 *
 * The hub owns this helper; every widget that renders channel HTML — in the hub itself or in
 * downstream provider packages — imports it. The Messages module's `channel-payload-renderer`
 * widget calls this before any `dangerouslySetInnerHTML`-style render.
 *
 * Implementation note: backed by `sanitize-html` (CommonJS, server-friendly) rather than
 * DOMPurify so the same code runs in Jest without ESM transform gymnastics. SPEC-045d §4.6
 * specifies "DOMPurify or equivalent" — `sanitize-html` is an allowlist-based equivalent
 * widely used for the same sanitization shape.
 *
 * Allowlist is tuned for email + chat HTML:
 *   - Preserves typical email layout primitives (table-based layouts, inline images, basic typography).
 *   - Defers network images until the reader explicitly opts in for that message.
 *   - Strips `<script>`, `<style>`, `<iframe>`, event handlers, and sender-supplied CSS classes.
 *   - Blocks `javascript:` and `data:` URLs except `data:image/*;base64,…` (inline base64 images, common in email).
 */

const ALLOWED_TAGS = [
  'a',
  'img',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'p',
  'br',
  'hr',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'em',
  'b',
  'i',
  'u',
  's',
  'blockquote',
  'code',
  'pre',
  'span',
  'div',
]

const ALLOWED_SCHEMES = ['http', 'https', 'mailto', 'tel']
const ALLOWED_SCHEMES_BY_TAG = {
  img: ['data'],
}

/**
 * Safe CSS color value shapes only: hex (#rgb / #rgba / #rrggbb / #rrggbbaa),
 * rgb()/rgba(), hsl()/hsla(), and bare named colors (`red`, `transparent`,
 * `currentcolor`, …). Deliberately rejects any value containing `url(` or
 * `expression(` so a `color`/`background-color` declaration can never smuggle a
 * CSS-based tracking beacon or legacy-IE script expression past the sanitizer.
 */
const SAFE_CSS_COLOR =
  /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$|^rgba?\([\d.,\s%]{1,64}\)$|^hsla?\([\d.,\s%]{1,64}\)$|^[a-z]{1,32}$/i

function boundedCssNumber(integer: string): string {
  return String.raw`0*(?:${integer}(?:\.\d+)?|\.\d+)`
}

const CSS_ZERO = String.raw`(?:0+(?:\.0+)?|\.0+)`
const SAFE_CSS_LENGTH = String.raw`(?:${CSS_ZERO}|${boundedCssNumber('[0-9]{1,2}')}px|${boundedCssNumber('[0-4]')}r?em)`
const SAFE_CSS_SPACING = String.raw`(?:${SAFE_CSS_LENGTH}|${boundedCssNumber('[0-4]?[0-9]')}%)`
const SAFE_CSS_BORDER_PART = String.raw`(?:${CSS_ZERO}|${boundedCssNumber('[0-9]')}px|${boundedCssNumber('0')}r?em|[a-z]+)`

const SAFE_CSS_FONT_SIZE = new RegExp(String.raw`^(?:${SAFE_CSS_LENGTH}|${boundedCssNumber('[0-4]?[0-9]{1,2}')}%)$`, 'i')
const SAFE_CSS_BOX_SPACING = new RegExp(String.raw`^${SAFE_CSS_SPACING}(?:\s+${SAFE_CSS_SPACING}){0,3}$`, 'i')
const SAFE_CSS_BORDER = new RegExp(String.raw`^${SAFE_CSS_BORDER_PART}(?:\s+${SAFE_CSS_BORDER_PART}){0,2}$`, 'i')
const SAFE_CSS_BORDER_RADIUS = new RegExp(String.raw`^(?:${SAFE_CSS_LENGTH}|${boundedCssNumber('[0-9]{1,2}')}%|0*100(?:\.0+)?%)$`, 'i')

const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: ALLOWED_TAGS,
  allowedAttributes: {
    a: ['href', 'title'],
    img: ['src', 'alt', 'title', 'width', 'height', 'data-channel-remote-src'],
    '*': ['style', 'colspan', 'rowspan', 'width', 'height'],
  },
  allowedSchemes: ALLOWED_SCHEMES,
  allowedSchemesByTag: ALLOWED_SCHEMES_BY_TAG,
  allowedSchemesAppliedToAttributes: ['href', 'src'],
  allowProtocolRelative: false,
  transformTags: {
    img: (tagName, attributes) => {
      const { src } = attributes
      const safeAttributes = { ...attributes }
      delete safeAttributes.src
      delete safeAttributes['data-channel-remote-src']
      if (!src) return { tagName, attribs: safeAttributes }
      if (/^data:/i.test(src)) return { tagName, attribs: { ...safeAttributes, src } }
      try {
        const remoteUrl = new URL(src.startsWith('//') ? `https:${src}` : src)
        if (remoteUrl.protocol === 'http:' || remoteUrl.protocol === 'https:') {
          safeAttributes['data-channel-remote-src'] = remoteUrl.href
        }
      } catch {
        return { tagName, attribs: safeAttributes }
      }
      return { tagName, attribs: safeAttributes }
    },
  },
  // disable inline scripts in style attributes
  allowedStyles: {
    '*': {
      'background-color': [SAFE_CSS_COLOR],
      color: [SAFE_CSS_COLOR],
      'text-align': [/^left$|^right$|^center$|^justify$/i],
      'font-size': [SAFE_CSS_FONT_SIZE],
      'font-weight': [/^\d{3}$|^bold$|^normal$/],
      'font-style': [/^italic$|^normal$/],
      'text-decoration': [/^underline$|^line-through$|^none$/],
      padding: [SAFE_CSS_BOX_SPACING],
      margin: [SAFE_CSS_BOX_SPACING],
      border: [SAFE_CSS_BORDER],
      'border-radius': [SAFE_CSS_BORDER_RADIUS],
      // Permit only `display:none` so the hidden thread-token footer span
      // (`buildBodyFooter`) stays hidden when a sent email body is re-rendered.
      // Every other display value is stripped.
      display: [/^none$/],
    },
  },
  /**
   * data:image/<mime>;base64,... URLs in <img src=...> are explicitly allowed so inline
   * email images render. sanitize-html validates the base64 payload shape; if a future
   * payload tries to smuggle a non-image MIME type via data URL we strip it.
   */
  exclusiveFilter: (frame) => {
    if (frame.tag === 'img' && frame.attribs?.src) {
      const src = frame.attribs.src
      if (/^data:/i.test(src) && !/^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(src)) {
        return true
      }
    }
    return false
  },
}

/**
 * Sanitize an HTML string for safe rendering.
 *
 * @param html Raw HTML — may originate from an external channel (email body, Slack mrkdwn rendered to HTML, …).
 * @returns Sanitized HTML safe for `dangerouslySetInnerHTML`.
 */
export function sanitizeChannelHtml(html: string): string {
  if (!html) return ''
  return sanitizeHtml(truncateInboundEmailHtml(html).html, SANITIZE_OPTIONS)
}

export default sanitizeChannelHtml
