import type { Metadata } from 'next'
import { connection } from 'next/server'
import { createTranslator, type MessageKey, type Translate } from '@/i18n'
import { getStorefrontContext } from './api'

/** Adds a translated page title to the given metadata. A failed store context leaves the layout's default title. */
export async function titledMetadata(resolveTitle: (t: Translate) => string, base: Metadata = {}): Promise<Metadata> {
  await connection()
  try {
    const context = await getStorefrontContext()
    return { ...base, title: resolveTitle(createTranslator(context.effectiveLocale)) }
  } catch (error) {
    console.error('[storefront] page title failed', error)
    return base
  }
}

/** Account pages are never indexed. Pages opened from a mailed link also keep their address out of the referrer. */
export function accountMetadata(titleKey: MessageKey, options: { hideReferrer?: boolean } = {}): Promise<Metadata> {
  const base: Metadata = { robots: { index: false, follow: false } }
  if (options.hideReferrer) base.referrer = 'no-referrer'
  return titledMetadata((t) => t(titleKey), base)
}
