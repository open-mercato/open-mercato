import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { SignUpForm } from '@/components/account-forms'
import { getStorefrontContext } from '@/lib/api'
import { accountMetadata } from '@/lib/page-metadata'

export function generateMetadata(): Promise<Metadata> {
  return accountMetadata('account.createAccount')
}

export default async function SignUpPage() {
  const context = await getStorefrontContext()
  if (context.buyer.isAuthenticated) redirect('/account')
  return <SignUpForm />
}
