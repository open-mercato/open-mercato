"use client"

import { useSearchParams } from 'next/navigation'
import SalesDocumentsTable from '../../../components/documents/SalesDocumentsTable'

export default function SalesOrdersPage() {
  const params = useSearchParams()
  const from = params?.get('placedAtFrom') || undefined
  const to = params?.get('placedAtTo') || undefined
  return <SalesDocumentsTable key={JSON.stringify([from, to])} kind="order" placedAt={from || to ? { from, to } : undefined} />
}
