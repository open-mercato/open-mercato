import { offsetHeadings } from '@/lib/content-pages'
import type { StorefrontPageBody } from '@/lib/types'

const PROSE = [
  'flex flex-col gap-4 text-sf-body text-foreground',
  '[&_h2]:pt-4 [&_h2]:text-sf-title [&_h3]:pt-2 [&_h3]:text-sf-body-lg [&_h4]:text-sf-body',
  '[&_a]:underline [&_a]:underline-offset-4 [&_ol]:flex [&_ol]:list-decimal [&_ol]:flex-col [&_ol]:gap-2 [&_ol]:pl-5 [&_ul]:flex [&_ul]:list-disc [&_ul]:flex-col [&_ul]:gap-2 [&_ul]:pl-5',
  '[&_table]:w-full [&_table]:text-left [&_td]:border-b [&_td]:border-border [&_td]:py-2.5 [&_td]:pr-4 [&_th]:border-b [&_th]:border-border [&_th]:py-2.5 [&_th]:pr-4 [&_th]:font-normal [&_th]:text-muted-foreground',
].join(' ')

function isHtmlBody(body: StorefrontPageBody): body is { format: 'html'; value: string } {
  return body.format === 'html' && typeof body.value === 'string'
}

/**
 * The one place that reads a page body. `html` arrives sanitized by the API and is rendered as received.
 * Any other format, including block content this shop cannot draw yet, shows the fallback and never its value.
 */
export function ContentPageBody({ body, fallback }: { body: StorefrontPageBody; fallback: string }) {
  if (isHtmlBody(body)) return <div className={PROSE} dangerouslySetInnerHTML={{ __html: offsetHeadings(body.value) }} />
  console.error('[storefront] page body format not supported', body.format)
  return <p className="text-sf-body text-muted-foreground">{fallback}</p>
}
