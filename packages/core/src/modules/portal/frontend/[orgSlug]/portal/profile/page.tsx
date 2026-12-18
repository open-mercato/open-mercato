"use client"
import { useEffect, useMemo } from 'react'
import { extensionPoints } from '@open-mercato/core/modules/portal/extension-points'
import { replaceWithPageReload } from '@open-mercato/core/modules/portal/lib/navigation'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { usePortalContext } from '@open-mercato/ui/portal/PortalContext'
import { PortalPageHeader } from '@open-mercato/ui/portal/components/PortalPageHeader'
import { PortalCard, PortalCardHeader, PortalStatRow, PortalCardDivider } from '@open-mercato/ui/portal/components/PortalCard'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'

type Props = { params: { orgSlug: string } }

export default function PortalProfilePage({ params }: Props) {
  const t = useT()
  const locale = useLocale()
  const { auth } = usePortalContext()
  const { user, roles, resolvedFeatures, isPortalAdmin, loading } = auth

  // Leaving an authenticated page for the login page crosses the public/authenticated
  // boundary, so it must be a full page load — see `replaceWithPageReload`.
  useEffect(() => {
    if (!loading && !user) {
      replaceWithPageReload(`/${params.orgSlug}/portal/login`)
    }
  }, [loading, user, params.orgSlug])

  const injectionContext = useMemo(
    () => ({ orgSlug: params.orgSlug, user, roles, resolvedFeatures, isPortalAdmin }),
    [params.orgSlug, user, roles, resolvedFeatures, isPortalAdmin],
  )

  if (loading) {
    return <div className="flex items-center justify-center py-20"><Spinner /></div>
  }

  if (!user) return null

  const formatDate = (dateString: string | null) => {
    if (!dateString) return t('portal.dashboard.never', 'Never')
    return formatDisplayDateTime(dateString, locale) ?? dateString
  }

  return (
    <div className="flex flex-col gap-8">
      <PortalPageHeader
        label={t('portal.profile.label', 'Account')}
        title={t('portal.profile.title', 'Profile')}
      />

      <InjectionSpot spotId={extensionPoints.hosts.profileBefore.spotId} context={injectionContext} />

      <div className="grid gap-5 md:grid-cols-2">
        <PortalCard className="min-w-0">
          <PortalCardHeader label={t('portal.dashboard.profile', 'Profile')} title={user.displayName} />
          <div className="flex flex-col">
            <PortalStatRow
              label={t('portal.dashboard.email', 'Email')}
              value={
                <span className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
                  <span className="min-w-0 break-all">{user.email}</span>
                  <Badge variant={user.emailVerified ? 'default' : 'outline'} className="shrink-0 text-overline">
                    {user.emailVerified ? t('portal.dashboard.emailVerified', 'Verified') : t('portal.dashboard.emailNotVerified', 'Unverified')}
                  </Badge>
                </span>
              }
            />
            <PortalCardDivider />
            <PortalStatRow label={t('portal.dashboard.lastLogin', 'Last login')} value={formatDate(user.lastLoginAt)} />
            <PortalCardDivider />
            <PortalStatRow label={t('portal.dashboard.memberSince', 'Member since')} value={formatDate(user.createdAt)} />
            {isPortalAdmin ? (
              <>
                <PortalCardDivider />
                <PortalStatRow label={t('portal.dashboard.roles', 'Role')} value={<Badge className="text-overline">{t('portal.dashboard.portalAdmin', 'Portal Admin')}</Badge>} />
              </>
            ) : null}
          </div>
        </PortalCard>

        <PortalCard className="min-w-0">
          <PortalCardHeader label={t('portal.dashboard.roles', 'Roles')} title={t('portal.profile.rolesAssigned', '{count} assigned', { count: roles.length })} />
          {roles.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {roles.map((role) => (
                <span key={role.id} className="inline-flex items-center rounded-lg border px-3 py-1.5 text-xs font-medium">{role.name}</span>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t('portal.dashboard.noRoles', 'No roles assigned')}</p>
          )}
        </PortalCard>

        <PortalCard className="min-w-0 md:col-span-2">
          <PortalCardHeader label={t('portal.dashboard.permissions', 'Permissions')} title={t('portal.profile.featuresCount', '{count} features', { count: resolvedFeatures.length })} />
          {resolvedFeatures.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {resolvedFeatures.map((feature) => (
                <span key={feature} className="inline-flex items-center rounded-md border bg-muted/50 px-2 py-1 text-overline text-muted-foreground">{feature.startsWith('portal.')
                  ? t(`customer_accounts.admin.portalFeatures.${feature.slice('portal.'.length)}`, feature)
                  : feature}</span>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t('portal.dashboard.noPermissions', 'No permissions')}</p>
          )}
        </PortalCard>
      </div>

      <InjectionSpot spotId={extensionPoints.hosts.profileAfter.spotId} context={injectionContext} />
    </div>
  )
}
