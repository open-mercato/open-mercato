'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Pagination } from '@open-mercato/storefront-ui/primitives/pagination'
import { useT } from './translations'

export function LoadMore({ shown, total, href, hasMore, exactTotal = true, nextIndex }: { shown: number; total: number; href: string; hasMore: boolean; exactTotal?: boolean; nextIndex: number }) {
  const t = useT()
  const router = useRouter()
  const [pending, startTransition] = React.useTransition()
  const focusIndex = React.useRef<number | null>(null)

  React.useEffect(() => {
    if (focusIndex.current === null) return
    document.getElementById(`product-${focusIndex.current}`)?.focus()
    focusIndex.current = null
  }, [shown, nextIndex])

  if (!hasMore) return <div aria-hidden="true" className="pb-12" />

  return (
    <Pagination.LoadMore
      className="px-sf-gutter-sm pb-18 pt-10"
      shown={shown}
      total={total}
      hasMore={hasMore}
      href={href}
      loading={pending}
      labels={{ showing: exactTotal ? t('listing.showing', { shown, total }) : undefined, loadMore: t('listing.loadMore') }}
      onLoadMore={(event) => {
        event.preventDefault()
        focusIndex.current = nextIndex
        startTransition(() => router.push(href, { scroll: false }))
      }}
    />
  )
}
