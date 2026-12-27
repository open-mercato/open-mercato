import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { SignInForm } from '@/components/account-forms'
import { getStorefrontContext } from '@/lib/api'
import { readSignInNotice } from '@/lib/account-rules'
import { safeNextPath } from '@/lib/api-core'
import { accountMetadata } from '@/lib/page-metadata'

export function generateMetadata(): Promise<Metadata> {
  return accountMetadata('account.signIn')
}

type LoginSearch = { next?: string | string[]; notice?: string | string[] }

export default async function LoginPage({ searchParams }: { searchParams: Promise<LoginSearch> }) {
  const { next: rawNext, notice } = await searchParams
  const next = safeNextPath(Array.isArray(rawNext) ? rawNext[0] : rawNext)
  const context = await getStorefrontContext()
  if (context.buyer.isAuthenticated) redirect(next)
  return <SignInForm next={next} notice={readSignInNotice(notice)} />
}
