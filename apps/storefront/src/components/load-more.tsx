'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Pagination } from '@open-mercato/storefront-ui/primitives/pagination'
import { useT } from './translations'

export function LoadMore({ shown, total, href }: { shown: number; total: number; href: string }) {
  const t = useT()
  const router = useRouter()
  const [pending, startTransition] = React.useTransition()
  const focusIndex = React.useRef<number | null>(null)

  React.useEffect(() => {
    if (focusIndex.current === null || shown <= focusIndex.current) return
    document.getElementById(`product-${focusIndex.current}`)?.focus()
    focusIndex.current = null
  }, [shown])

  if (shown >= total) return <div aria-hidden="true" className="pb-12" />

  return (
    <Pagination.LoadMore
      className="px-sf-gutter-sm pb-18 pt-10"
      shown={shown}
      total={total}
      href={href}
      loading={pending}
      labels={{ showing: t('listing.showing', { shown, total }), loadMore: t('listing.loadMore') }}
      onLoadMore={(event) => {
        event.preventDefault()
        focusIndex.current = shown
        startTransition(() => router.push(href, { scroll: false }))
      }}
    />
  )
}
