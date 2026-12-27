import type { StorefrontPageRef } from './types'

/** The page the shop publishes its privacy policy under. Forms that take personal data link to it when it exists. */
export const PRIVACY_PAGE_SLUG = 'privacy'
export const FOOTER_PAGES = 12

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export type PageLink = { href: string; title: string }

export function isPageSlug(value: string): boolean {
  return value.length <= 120 && SLUG.test(value)
}

export function contentPageHref(slug: string): string {
  return `/pages/${slug}`
}

export function toPageLinks(pages: StorefrontPageRef[]): PageLink[] {
  return pages.filter((page) => isPageSlug(page.slug) && page.title.trim()).map((page) => ({ href: contentPageHref(page.slug), title: page.title.trim() }))
}

export function findPrivacyPage(pages: StorefrontPageRef[]): PageLink | null {
  const page = pages.find((entry) => entry.slug === PRIVACY_PAGE_SLUG && entry.title.trim())
  return page ? { href: contentPageHref(page.slug), title: page.title.trim() } : null
}

/**
 * The page has its own first-level heading, so authored headings move one level down when the body starts its own.
 * Only tag names change; the markup is otherwise rendered as the API sanitized it.
 */
export function offsetHeadings(html: string): string {
  if (!/<h1[\s>]/i.test(html)) return html
  return html.replace(/<(\/?)h([1-6])(?=[\s>])/gi, (_match, closing: string, level: string) => `<${closing}h${Math.min(6, Number(level) + 1)}`)
}
