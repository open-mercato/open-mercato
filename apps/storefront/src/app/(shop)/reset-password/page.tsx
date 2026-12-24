import type { Metadata } from 'next'
import { ResetPasswordForm } from '@/components/account-forms'
import { readToken } from '@/lib/account-rules'
import { accountMetadata } from '@/lib/page-metadata'

export function generateMetadata(): Promise<Metadata> {
  return accountMetadata('account.newPassword.title', { hideReferrer: true })
}

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const { token } = await searchParams
  return <ResetPasswordForm token={readToken(token)} />
}
