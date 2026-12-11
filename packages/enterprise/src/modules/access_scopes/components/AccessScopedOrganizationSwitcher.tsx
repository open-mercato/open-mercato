'use client'

import * as React from 'react'
import { usePathname } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { subscribeOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { PageAccessProvider, type PageAccessContextValue } from '@open-mercato/ui/backend/access/PageAccessContext'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import {
  accessScopePageOrganizationResponseSchema,
  type AccessScopePageOrganization,
} from '../data/validators'

const PAGE_ORGANIZATION_ENDPOINT = '/api/access_scopes/page-organization'

const acknowledgedAdjustments = new Set<string>()

export function resetAcknowledgedOrganizationAdjustments(): void {
  acknowledgedAdjustments.clear()
}

type AdjustedPageOrganization = AccessScopePageOrganization & { effectiveOrganizationId: string }

function isAdjusted(page: AccessScopePageOrganization | null): page is AdjustedPageOrganization {
  return !!page && page.adjusted && typeof page.effectiveOrganizationId === 'string'
}

type ResolvedPageOrganization = { key: string; page: AccessScopePageOrganization | null }

function usePageOrganization(pathname: string): AccessScopePageOrganization | null {
  const [resolved, setResolved] = React.useState<ResolvedPageOrganization | null>(null)
  const [scopeVersion, setScopeVersion] = React.useState(0)

  const requestKey = `${scopeVersion}|${pathname}`

  React.useEffect(() => subscribeOrganizationScopeChanged(() => setScopeVersion((version) => version + 1)), [])

  React.useEffect(() => {
    if (!pathname.startsWith('/backend')) {
      setResolved(null)
      return undefined
    }
    let cancelled = false
    const load = async () => {
      try {
        const response = await apiCall<unknown>(`${PAGE_ORGANIZATION_ENDPOINT}?path=${encodeURIComponent(pathname)}`)
        if (cancelled) return
        const parsed = response.ok ? accessScopePageOrganizationResponseSchema.safeParse(response.result) : null
        setResolved({ key: requestKey, page: parsed?.success ? parsed.data : null })
      } catch {
        if (!cancelled) setResolved({ key: requestKey, page: null })
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [pathname, requestKey])

  return resolved?.key === requestKey ? resolved.page : null
}

function buildAdjustmentKey(pathname: string, page: AdjustedPageOrganization): string {
  return [pathname, page.preferredOrganizationId ?? '', page.effectiveOrganizationId].join('|')
}

type OrganizationAdjustedDialogProps = {
  open: boolean
  page: AdjustedPageOrganization
  onAcknowledge: () => void
}

function OrganizationAdjustedDialog({ open, page, onAcknowledge }: OrganizationAdjustedDialogProps) {
  const t = useT()
  const area = page.areaLabel ?? t('access_scopes.switcher.dialog.thisArea', 'this area')
  const effective = page.effectiveOrganizationName ?? t('access_scopes.switcher.dialog.anotherOrganization', 'another organization')
  const preferred = page.preferredOrganizationName ?? t('access_scopes.switcher.dialog.currentSelection', 'your current selection')
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onAcknowledge() }}>
      <DialogContent
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            onAcknowledge()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('access_scopes.switcher.dialog.title', 'Organization adjusted for this page')}</DialogTitle>
          <DialogDescription>
            {t(
              'access_scopes.switcher.dialog.message',
              'In {area} you work in {effective}. Your choice {preferred} is kept for other areas.',
              { area, effective, preferred },
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" onClick={onAcknowledge}>
            {t('access_scopes.switcher.dialog.ok', 'OK')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function createAccessScopedOrganizationSwitcher<TProps extends object>(
  Original: React.ComponentType<TProps>,
): React.ComponentType<TProps> {
  const AccessScopedOrganizationSwitcher = (props: TProps) => {
    const t = useT()
    const pathname = usePathname() ?? ''
    const page = usePageOrganization(pathname)
    const adjustedPage = isAdjusted(page) ? page : null
    const adjustmentKey = adjustedPage ? buildAdjustmentKey(pathname, adjustedPage) : null
    const [openKey, setOpenKey] = React.useState<string | null>(null)

    React.useEffect(() => {
      setOpenKey(adjustmentKey && !acknowledgedAdjustments.has(adjustmentKey) ? adjustmentKey : null)
    }, [adjustmentKey])

    const acknowledge = React.useCallback(() => {
      setOpenKey((current) => {
        if (current) acknowledgedAdjustments.add(current)
        return null
      })
    }, [])

    const accessValue = React.useMemo<PageAccessContextValue | null>(
      () => (adjustedPage
        ? { effectiveOrganizationId: adjustedPage.effectiveOrganizationId, requiredFeatures: adjustedPage.requiredFeatures }
        : null),
      [adjustedPage],
    )

    return (
      <PageAccessProvider value={accessValue}>
        <Original {...props} />
        {adjustedPage ? (
          <span
            className="hidden max-w-48 truncate text-xs text-muted-foreground md:inline"
            data-testid="access-scopes-effective-organization"
          >
            {t('access_scopes.switcher.indicator', 'On this page: {organization}', {
              organization: adjustedPage.effectiveOrganizationName ?? adjustedPage.effectiveOrganizationId,
            })}
          </span>
        ) : null}
        {adjustedPage ? (
          <OrganizationAdjustedDialog open={openKey !== null} page={adjustedPage} onAcknowledge={acknowledge} />
        ) : null}
      </PageAccessProvider>
    )
  }
  AccessScopedOrganizationSwitcher.displayName = 'AccessScopedOrganizationSwitcher'
  return AccessScopedOrganizationSwitcher
}
