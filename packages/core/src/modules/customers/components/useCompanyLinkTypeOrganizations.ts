"use client"

import * as React from 'react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { reportCompanyLinkFailure } from './detail/companyLinkTypes'

const ORGANIZATION_SWITCHER_ENDPOINT = '/api/directory/organization-switcher'

export type CompanyLinkTypeOrganization = { id: string; label: string }

type OrganizationNode = { id: string; name: string; selectable?: boolean; children?: OrganizationNode[] }
type OrganizationSwitcherPayload = { items?: OrganizationNode[]; selectedId?: string | null }

type OrganizationsState = {
  status: 'loading' | 'ready' | 'failed'
  options: CompanyLinkTypeOrganization[]
  labels: ReadonlyMap<string, string>
}

const EMPTY_STATE: OrganizationsState = { status: 'loading', options: [], labels: new Map() }

/**
 * Lists the organizations the current scope covers: the selected organization with its
 * descendants, or every selectable one when all organizations are shown. Labels carry the
 * path, because organizations in different branches can share a name.
 */
export function resolveScopeOrganizations(payload: OrganizationSwitcherPayload | null | undefined): Omit<OrganizationsState, 'status'> {
  const options: CompanyLinkTypeOrganization[] = []
  const labels = new Map<string, string>()
  const selectedId = payload?.selectedId ?? null
  const visit = (nodes: OrganizationNode[], path: string[], insideSelection: boolean) => {
    for (const node of nodes) {
      const nodePath = [...path, node.name]
      const label = nodePath.join(' / ')
      const inScope = insideSelection || node.id === selectedId
      labels.set(node.id, label)
      if (inScope && node.selectable !== false) options.push({ id: node.id, label })
      visit(node.children ?? [], nodePath, inScope)
    }
  }
  visit(Array.isArray(payload?.items) ? payload.items : [], [], selectedId === null)
  return { options, labels }
}

export function useCompanyLinkTypeOrganizations(errorMessage: string): OrganizationsState & { scopeVersion: number; reload: () => void } {
  const scopeVersion = useOrganizationScopeVersion()
  const [state, setState] = React.useState<OrganizationsState>(EMPTY_STATE)
  const [reloadToken, setReloadToken] = React.useState(0)
  const reload = React.useCallback(() => setReloadToken((value) => value + 1), [])

  React.useEffect(() => {
    let cancelled = false
    setState((current) => ({ ...current, status: 'loading' }))
    readApiResultOrThrow<OrganizationSwitcherPayload>(ORGANIZATION_SWITCHER_ENDPOINT, undefined, { errorMessage })
      .then((payload) => {
        if (!cancelled) setState({ status: 'ready', ...resolveScopeOrganizations(payload) })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        reportCompanyLinkFailure('customers.company_link_type_organizations_load_failed', error)
        setState({ ...EMPTY_STATE, status: 'failed' })
      })
    return () => {
      cancelled = true
    }
  }, [errorMessage, reloadToken, scopeVersion])

  return { ...state, scopeVersion, reload }
}
