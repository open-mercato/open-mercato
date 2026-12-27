import Link from 'next/link'
import { readEnvironment, resolveMediaUrl } from '@/lib/api-core'
import type { StorefrontContext } from '@/lib/types'

export function StoreLogo({ store, className }: { store: StorefrontContext['store']; className?: string }) {
  const logoUrl = resolveMediaUrl(store.settings.branding?.logoUrl ?? null, readEnvironment())
  return (
    <Link href="/" className={`inline-flex shrink-0 items-center rounded-sf-button outline-none focus-visible:shadow-focus ${className ?? ''}`}>
      {logoUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={logoUrl} alt={store.name} className="h-8 w-auto" />
      ) : (
        <span className="text-sf-title">{store.name}</span>
      )}
    </Link>
  )
}
