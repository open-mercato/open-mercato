import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { LogOut } from 'lucide-react'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { signOut } from '@/app/actions/account'
import { AccountSection } from '@/components/account-frame'
import { PasswordChangeForm, ProfileForm } from '@/components/account-forms'
import { getStorefrontContext } from '@/lib/api'
import { readProfile } from '@/lib/account'
import { createTranslator } from '@/i18n'
import { accountMetadata } from '@/lib/page-metadata'

export function generateMetadata(): Promise<Metadata> {
  return accountMetadata('account.title')
}

export default async function AccountPage() {
  const context = await getStorefrontContext()
  if (!context.buyer.isAuthenticated) redirect('/login?next=/account')
  const t = createTranslator(context.effectiveLocale)
  const profile = await readProfile()
  const displayName = profile?.displayName ?? context.buyer.displayName
  const editable = Boolean(profile?.canManage && displayName)
  const rows: Array<{ label: string; value: string | null }> = [
    { label: t('account.email'), value: profile?.email ?? null },
    { label: t('account.company'), value: context.buyer.companyName },
    { label: t('account.name'), value: editable ? null : displayName },
  ]
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col px-sf-gutter-sm pb-16 pt-6 sm:px-sf-gutter-md lg:pt-10">
      <header className="flex items-center justify-between gap-4 pb-6 lg:pb-8">
        <h1 className="text-sf-display-s">{t('account.title')}</h1>
        <form action={signOut}>
          <Button type="submit" variant="ghost" className="-mr-3">
            <LogOut aria-hidden="true" />
            {t('account.signOut')}
          </Button>
        </form>
      </header>
      <AccountSection id="account-details" title={t('account.details')}>
        <dl className="flex flex-col gap-5">
          {rows.filter((row) => row.value).map((row) => (
            <div key={row.label} className="flex min-w-0 flex-col gap-1">
              <dt className="text-sf-body-sm text-muted-foreground">{row.label}</dt>
              <dd className="break-words text-sf-body">{row.value}</dd>
            </div>
          ))}
        </dl>
        {editable && displayName ? <ProfileForm displayName={displayName} /> : null}
      </AccountSection>
      {profile ? (
        <AccountSection id="account-password" title={t('account.password')}>
          <PasswordChangeForm />
        </AccountSection>
      ) : null}
    </div>
  )
}
