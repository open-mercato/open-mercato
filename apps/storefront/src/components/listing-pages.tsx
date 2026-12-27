'use client'

import * as React from 'react'
import { LoadMore } from './load-more'

type PageSlot = { page: number; count: number; children: React.ReactNode }

type ListingPagesProps = PageSlot & {
  total: number
  totalPages: number
  href: string
  exactTotal: boolean
  pageSize: number
  empty: React.ReactNode
}

export function ListingPages({ page, count, children, total, totalPages, href, exactTotal, pageSize, empty }: ListingPagesProps) {
  const [stored, setStored] = React.useState({ page, count, children, slots: [{ page, count, children }] })
  let slots = stored.slots
  if (stored.page !== page || stored.children !== children || stored.count !== count) {
    slots = [...stored.slots.filter((slot) => slot.page < page), { page, count, children }]
    setStored({ page, count, children, slots })
  }
  const shown = slots.reduce((sum, slot) => sum + slot.count, 0)
  const hasMore = page < totalPages
  return (
    <>
      {shown === 0 ? empty : null}
      {slots.map((slot) => <React.Fragment key={slot.page}>{slot.children}</React.Fragment>)}
      {shown > 0 || hasMore ? (
        <LoadMore shown={shown} total={total} href={href} hasMore={hasMore} exactTotal={exactTotal} nextIndex={page * pageSize} />
      ) : null}
    </>
  )
}
