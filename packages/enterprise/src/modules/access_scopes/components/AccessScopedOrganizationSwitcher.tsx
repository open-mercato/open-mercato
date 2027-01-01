'use client'

import * as React from 'react'
import { usePathname } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { usePageAccessContext } from '@open-mercato/ui/backend/access/PageAccessContext'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'

const ORGANIZATION_SWITCHER_ENDPOINT = '/api/directory/organization-switcher'
const SELECTED_ORGANIZATION_COOKIE = 'om_selected_org'

const acknowledgedAdjustments = new Set<string>()

export function resetAcknowledgedOrganizationAdjustments(): void {
  acknowledgedAdjustments.clear()
}

type AdjustedPageOrganization = {
  areaName: string | null
  effectiveOrganizationId: string
  effectiveOrganizationName: string | null
  preferredOrganizationId: string | null
  preferredOrganizationName: string | null
}

type OrganizationNode = { id: string; name: string; children: OrganizationNode[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function collectOrganizationNames(nodes: unknown, names: Map<string, string>): Map<string, string> {
  if (!Array.isArray(nodes)) return names
  for (const node of nodes) {
    if (!isRecord(node)) continue
    const organization = node as Partial<OrganizationNode>
    if (typeof organization.id === 'string' && typeof organization.name === 'string') names.set(organization.id, organization.name)
    collectOrganizationNames(organization.children, names)
  }
  return names
}

function readPreferredOrganizationCookie(): string | null {
  if (typeof document === 'undefined') return null
  for (const entry of document.cookie.split(';')) {
    const trimmed = entry.trim()
    if (!trimmed.startsWith(`${SELECTED_ORGANIZATION_COOKIE}=`)) continue
    try {
      const value = decodeURIComponent(trimmed.slice(SELECTED_ORGANIZATION_COOKIE.length + 1))
      return value.length > 0 ? value : null
    } catch {
      return null
    }
  }
  return null
}

function useOrganizationNames(enabled: boolean): Map<string, string> | null {
  const [names, setNames] = React.useState<Map<string, string> | null>(null)
  React.useEffect(() => {
    if (!enabled) return undefined
    let cancelled = false
    const load = async () => {
      try {
        const response = await apiCall<unknown>(ORGANIZATION_SWITCHER_ENDPOINT)
        if (cancelled) return
        const items = response.ok && isRecord(response.result) ? response.result.items : null
        setNames(collectOrganizationNames(items, new Map()))
      } catch {
        if (!cancelled) setNames(new Map())
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [enabled])
  return enabled ? names : null
}

function useAdjustedPageOrganization(): AdjustedPageOrganization | null {
  const t = useT()
  const pageAccess = usePageAccessContext()
  const scopeVersion = useOrganizationScopeVersion()
  const effectiveOrganizationId = pageAccess?.adjusted === true ? pageAccess.effectiveOrganizationId : null
  const pageTitle = pageAccess?.pageTitle?.trim() || null
  const pageTitleKey = pageAccess?.pageTitleKey?.trim() || null
  const names = useOrganizationNames(effectiveOrganizationId !== null)
  return React.useMemo(() => {
    void scopeVersion
    if (!effectiveOrganizationId) return null
    const preferredOrganizationId = readPreferredOrganizationCookie()
    const preferredOrganizationName = preferredOrganizationId === ALL_ORGANIZATIONS_COOKIE_VALUE
      ? t('access_scopes.switcher.allOrganizations', 'All organizations')
      : (preferredOrganizationId ? names?.get(preferredOrganizationId) ?? null : null)
    const translatedTitle = pageTitleKey ? t(pageTitleKey, pageTitle ?? pageTitleKey) : null
    const areaName = translatedTitle && translatedTitle !== pageTitleKey ? translatedTitle : pageTitle
    return {
      areaName,
      effectiveOrganizationId,
      effectiveOrganizationName: names?.get(effectiveOrganizationId) ?? null,
      preferredOrganizationId,
      preferredOrganizationName,
    }
  }, [effectiveOrganizationId, names, pageTitle, pageTitleKey, scopeVersion, t])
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
            {page.areaName
              ? t(
                'access_scopes.switcher.dialog.messageInArea',
                'In {area} you work in {effective}. Your choice {preferred} is kept for other areas.',
                { area: page.areaName, effective, preferred },
              )
              : t(
                'access_scopes.switcher.dialog.message',
                'In this area you work in {effective}. Your choice {preferred} is kept for other areas.',
                { effective, preferred },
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
    const adjustedPage = useAdjustedPageOrganization()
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

    return (
      <>
        <Original {...props} />
        {adjustedPage?.effectiveOrganizationName ? (
          <span
            className="hidden max-w-48 truncate text-xs text-muted-foreground md:inline"
            data-testid="access-scopes-effective-organization"
          >
            {t('access_scopes.switcher.indicator', 'On this page: {organization}', {
              organization: adjustedPage.effectiveOrganizationName,
            })}
          </span>
        ) : null}
        {adjustedPage ? (
          <OrganizationAdjustedDialog open={openKey !== null} page={adjustedPage} onAcknowledge={acknowledge} />
        ) : null}
      </>
    )
  }
  AccessScopedOrganizationSwitcher.displayName = 'AccessScopedOrganizationSwitcher'
  return AccessScopedOrganizationSwitcher
}
