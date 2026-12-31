import type { Metadata } from 'next'
import { ResetRequestForm } from '@/components/account-forms'
import { accountMetadata } from '@/lib/page-metadata'

export function generateMetadata(): Promise<Metadata> {
  return accountMetadata('account.reset.title')
}

export default function ForgotPasswordPage() {
  return <ResetRequestForm />
}
