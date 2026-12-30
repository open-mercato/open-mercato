export const MAX_INBOUND_EMAIL_HTML_BODY_CHARS = 512 * 1024

/**
 * Bound untrusted inbound email HTML so a multi-megabyte payload cannot bloat
 * `MessageChannelLink.channelPayload` or stall message rendering on every read.
 * Avoids splitting a UTF-16 surrogate pair at the cutoff boundary.
 */
export function truncateInboundEmailHtml(html: string): { html: string; truncated: boolean } {
  if (html.length <= MAX_INBOUND_EMAIL_HTML_BODY_CHARS) {
    return { html, truncated: false }
  }
  let end = MAX_INBOUND_EMAIL_HTML_BODY_CHARS
  const lastCode = html.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1
  }
  return { html: html.slice(0, end), truncated: true }
}
