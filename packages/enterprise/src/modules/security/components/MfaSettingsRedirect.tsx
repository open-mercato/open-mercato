'use client'

import Link from 'next/link.js'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Section } from '@open-mercato/ui/blocks/section'
import { Button } from '@open-mercato/ui/primitives/button'
import { Skeleton } from '@open-mercato/ui/primitives/skeleton'
import { useMfaStatus } from './hooks/useMfaStatus'

const mfaSettingsHref = '/backend/profile/security/mfa'

export default function MfaSettingsRedirect() {
  const t = useT()
  const { loading, loadError, methods, providers } = useMfaStatus()
  const known = !loading && !loadError
  const enrolled = known && methods.length > 0
  const missing = known && methods.length === 0

  const methodNames = methods.map(
    (method) => method.label ?? providers.find((provider) => provider.type === method.type)?.label ?? method.type,
  )

  return (
    <Section
      title={t('security.profile.mfa.title', 'Multi-factor authentication')}
      icon={enrolled ? 'shield-check' : missing ? 'shield-alert' : 'shield'}
      headerTrailing={(
        <Button type="button" asChild variant={missing ? 'default' : 'outline'} size="sm" className="font-normal">
          <Link
            href={mfaSettingsHref}
            aria-label={missing
              ? t('security.profile.mfa.setUp', 'Set up MFA')
              : t('security.profile.mfa.manage', 'Manage MFA settings')}
          >
            {missing
              ? t('security.profile.mfa.setUpAction', 'Set up')
              : t('security.profile.mfa.manageAction', 'Manage')}
          </Link>
        </Button>
      )}
    >
      {loading ? (
        <Skeleton className="ml-6 h-5 w-40" />
      ) : enrolled ? (
        <p className="flex flex-wrap gap-x-3 pl-6 text-sm leading-5">
          <span className="text-status-success-text">{t('security.profile.mfa.status.enabled', 'Enabled')}</span>
          <span className="text-muted-foreground">
            {methodNames.join(t('auth.password.requirements.separator', ', '))}
          </span>
        </p>
      ) : missing ? (
        <p className="pl-6 text-sm leading-5 text-muted-foreground">
          {t('security.profile.mfa.status.notSetUp', 'Not set up')}
        </p>
      ) : null}
    </Section>
  )
}
