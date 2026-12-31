import type { Metadata } from 'next'
import { ConfirmEmailForm } from '@/components/account-forms'
import { readToken } from '@/lib/account-rules'
import { accountMetadata } from '@/lib/page-metadata'

export function generateMetadata(): Promise<Metadata> {
  return accountMetadata('account.verify.title', { hideReferrer: true })
}

export default async function VerifyPage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const { token } = await searchParams
  return <ConfirmEmailForm token={readToken(token)} />
}
