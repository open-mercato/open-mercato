"use client"
import * as React from 'react'
import { usePathname } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { extractCustomFieldEntries } from '@open-mercato/shared/lib/crud/custom-fields-client'
import { E } from '#generated/entities.ids.generated'
import { OrganizationSelect } from '@open-mercato/core/modules/directory/components/OrganizationSelect'
import {
  buildOrganizationTreeOptions,
  type OrganizationTreeNode,
  type OrganizationTreeOption,
} from '@open-mercato/core/modules/directory/lib/tree'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm, type CrudField, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { deleteCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { ErrorMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'

type TreeResponse = {
  items: OrganizationTreeNode[]
}

type OrganizationResponse = {
  items: Array<{
    id: string
    name: string
    slug?: string | null
    tenantId: string
    tenantName?: string | null
    parentId: string | null
    childIds: string[]
    ancestorIds: string[]
    descendantIds: string[]
    isActive: boolean
    pathLabel: string
    updatedAt?: string | null
    updated_at?: string | null
  } & Record<string, unknown>>
}

const TREE_STEP = 16
const TREE_PADDING = 12

export default function EditOrganizationPage({ params }: { params?: { id?: string } }) {
  const orgId = params?.id
  const t = useT()
  const pathname = usePathname()
  const [initialValues, setInitialValues] = React.useState<Record<string, unknown> | null>(null)
  const [pathLabel, setPathLabel] = React.useState<string>('')
  const [tenantId, setTenantId] = React.useState<string | null>(null)
  const [tenantName, setTenantName] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const [parentTree, setParentTree] = React.useState<OrganizationTreeNode[]>([])
  const [childSummary, setChildSummary] = React.useState<OrganizationTreeOption[]>([])
  const [actorIsSuperAdmin, setActorIsSuperAdmin] = React.useState(false)
  const skipTenantEffectRef = React.useRef(true)

  React.useEffect(() => {
    let cancelled = false
    async function loadActor() {
      try {
        const { ok, result } = await apiCall<{ isSuperAdmin?: boolean }>('/api/directory/organization-switcher')
        if (!cancelled && ok) setActorIsSuperAdmin(Boolean(result?.isSuperAdmin))
      } catch {
        if (!cancelled) setActorIsSuperAdmin(false)
      }
    }
    loadActor()
    return () => { cancelled = true }
  }, [])

  const markSelectable = React.useCallback((nodes: OrganizationTreeNode[], excluded: Set<string>): OrganizationTreeNode[] => (
    nodes.map((node) => ({
      ...node,
      selectable: !excluded.has(node.id),
      children: Array.isArray(node.children) ? markSelectable(node.children, excluded) : [],
    }))
  ), [])

  const loadParentTree = React.useCallback(async (
    targetTenantId: string | null,
    excludedIds: Iterable<string>,
  ): Promise<OrganizationTreeNode[]> => {
    const treeParams = new URLSearchParams({ view: 'tree', includeInactive: 'true' })
    if (targetTenantId) treeParams.set('tenantId', targetTenantId)
    if (orgId) treeParams.set('ids', orgId)
    try {
      const { ok, result } = await apiCall<TreeResponse>(`/api/directory/organizations?${treeParams.toString()}`)
      if (!ok) {
        setParentTree([])
        return []
      }
      const baseTree = Array.isArray(result?.items) ? result.items ?? [] : []
      const excludedSet = new Set<string>(excludedIds)
      if (orgId) excludedSet.add(orgId)
      setParentTree(markSelectable(baseTree, excludedSet))
      return baseTree
    } catch {
      setParentTree([])
      return []
    }
  }, [markSelectable, orgId])

  React.useEffect(() => {
    if (!orgId) return
    const currentOrgId = orgId
    let cancelled = false
    async function load() {
      setLoading(true)
      setError(null)
      setIsNotFound(false)
      try {
        const { ok, status, result } = await apiCall<OrganizationResponse>(
          `/api/directory/organizations?view=manage&ids=${currentOrgId}&status=all&includeInactive=true&page=1&pageSize=1`,
        )
        if (!ok) {
          if (status === 404) {
            if (!cancelled) setIsNotFound(true)
            return
          }
          throw new Error(t('directory.organizations.form.errors.load', 'Failed to load organization'))
        }
        const record = Array.isArray(result?.items) ? result.items?.[0] : undefined
        if (!record) {
          if (!cancelled) setIsNotFound(true)
          return
        }
        const resolvedTenantId = record.tenantId || null
        setTenantId(resolvedTenantId)
        setTenantName(record.tenantName ?? null)
        const baseTree = await loadParentTree(resolvedTenantId, record.descendantIds ?? [])
        const fullTree = buildOrganizationTreeOptions(baseTree)
        const nodeMap = new Map(fullTree.map((opt) => [opt.value, opt]))
        const childrenDetails = record.childIds
          .map((id) => nodeMap.get(id))
          .filter((node): node is OrganizationTreeOption => !!node)
        setChildSummary(childrenDetails)

        const customValues = extractCustomFieldEntries(record as Record<string, unknown>)
        setInitialValues({
          id: record.id,
          name: record.name,
          slug: record.slug ?? '',
          parentId: record.parentId || '',
          isActive: record.isActive,
          tenantId: resolvedTenantId,
          updatedAt: typeof record.updatedAt === 'string'
            ? record.updatedAt
            : typeof record.updated_at === 'string'
              ? record.updated_at
              : null,
          ...customValues,
        })
        setPathLabel(record.pathLabel)
      } catch (err: unknown) {
        if (!cancelled) {
          const fallback = t('directory.organizations.form.errors.load', 'Failed to load organization')
          const message = err instanceof Error && err.message ? err.message : fallback
          setError(message)
        }
      } finally {
        if (!cancelled) {
          skipTenantEffectRef.current = false
          setLoading(false)
        }
      }
    }
    load()
    return () => { cancelled = true }
  }, [loadParentTree, orgId, t])

  React.useEffect(() => {
    if (!actorIsSuperAdmin) return
    if (skipTenantEffectRef.current) {
      skipTenantEffectRef.current = false
      return
    }
    if (!orgId) return
    if (!tenantId) {
      setParentTree([])
      setChildSummary([])
      return
    }
    void loadParentTree(tenantId, [])
    setChildSummary([])
  }, [actorIsSuperAdmin, loadParentTree, orgId, tenantId])

  const fields = React.useMemo<CrudField[]>(() => [
    ...(actorIsSuperAdmin ? [
      {
        id: 'tenantId',
        label: t('directory.organizations.form.field.tenant', 'Tenant'),
        type: 'custom',
        component: () => (
          <div>
            <p className="text-sm">{tenantName ?? '—'}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {t('directory.organizations.form.field.tenantReadonlyDescription', 'Tenant cannot be changed for an existing organization.')}
            </p>
          </div>
        ),
      } as CrudField,
    ] : []),
    { id: 'name', label: t('directory.organizations.form.field.name', 'Name'), type: 'text', required: true },
    {
      id: 'slug',
      label: t('directory.organizations.form.field.slug', 'Slug'),
      type: 'text',
      description: t('directory.organizations.form.field.slug.description', 'URL-safe identifier used for the customer portal (lowercase letters, numbers, hyphens, underscores).'),
    },
    {
      id: 'parentId',
      label: t('directory.organizations.form.field.parent', 'Parent'),
      type: 'custom',
      component: ({ id, value, setValue }) => (
        <OrganizationSelect
          id={id}
          value={value ? String(value) : null}
          onChange={(next) => setValue(next ?? '')}
          nodes={parentTree}
          includeEmptyOption
          emptyOptionLabel={t('directory.organizations.form.rootOption', '— Root level —')}
          className="w-full h-9 rounded border px-2 text-sm"
        />
      ),
    },
    {
      id: 'childrenInfo',
      label: t('directory.organizations.form.field.children', 'Children'),
      type: 'custom',
      component: () => {
        if (!childSummary.length) {
          return <p className="text-xs text-muted-foreground">{t('directory.organizations.form.children.empty', 'No direct children assigned.')}</p>
        }
        return (
          <ul className="space-y-1 text-sm">
            {childSummary.map((child) => (
              <li key={child.value} className="leading-none">
                <span style={{ paddingLeft: child.depth > 0 ? TREE_PADDING + (child.depth - 1) * TREE_STEP : 0 }}>
                  {child.depth > 0 ? <span className="text-muted-foreground">↳ </span> : null}
                  {child.name}
                </span>
              </li>
            ))}
          </ul>
        )
      },
    },
    { id: 'isActive', label: t('directory.organizations.form.field.isActive', 'Active'), type: 'checkbox' },
  ], [actorIsSuperAdmin, childSummary, parentTree, t, tenantId, tenantName])

  const detailFields = React.useMemo(() => (
    actorIsSuperAdmin
      ? ['tenantId', 'name', 'slug', 'parentId', 'childrenInfo', 'isActive']
      : ['name', 'slug', 'parentId', 'childrenInfo', 'isActive']
  ), [actorIsSuperAdmin])

  const groups: CrudFormGroup[] = React.useMemo(() => ([
    { id: 'details', title: t('directory.organizations.form.group.details', 'Details'), column: 1, fields: detailFields },
    { id: 'custom', title: t('directory.organizations.form.group.customFields', 'Custom Data'), column: 2, kind: 'customFields' },
  ]), [detailFields, t])

  // Publish page-load record context to the AppShell-owned `backend:record:current`
  // mount so the enterprise record_locks widget resolves `directory.organization` + id
  // explicitly. The resourceKind mirrors the CrudForm `versionHistory` so the held
  // lock matches the save-time conflict surface for the same organization.
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'directory.organization',
      resourceId: orgId || null,
      updatedAt: typeof initialValues?.updatedAt === 'string' ? initialValues.updatedAt : null,
      data: initialValues,
      path: pathname,
    }),
  )

  if (!orgId) {
    return (
      <Page>
        <PageBody>
          <div className="rounded border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {t('directory.organizations.form.errors.missingId', 'Organization identifier is missing.')}
          </div>
        </PageBody>
      </Page>
    )
  }

  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('directory.organizations.form.errors.notFound', 'Organization not found')}
            backHref="/backend/directory/organizations"
            backLabel={t('directory.organizations.form.actions.backToList', 'Back to organizations')}
          />
        </PageBody>
      </Page>
    )
  }

  if (error && !loading && !initialValues) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={error} />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <CrudForm
          title={t('directory.organizations.form.title.edit', 'Edit Organization')}
          titleHeadingLevel={1}
          backHref="/backend/directory/organizations"
          versionHistory={{ resourceKind: 'directory.organization', resourceId: orgId ? String(orgId) : '' }}
          fields={fields}
          groups={groups}
          entityId={E.directory.organization}
          initialValues={initialValues ?? { id: orgId, tenantId: tenantId ?? null, name: '', slug: '', parentId: '', isActive: true, childIds: [] }}
          optimisticLockUpdatedAt={typeof initialValues?.updatedAt === 'string' ? initialValues.updatedAt : null}
          isLoading={loading}
          loadingMessage={t('directory.organizations.form.loading', 'Loading organization...')}
          submitLabel={t('directory.organizations.form.action.save', 'Save')}
          cancelHref="/backend/directory/organizations"
          successRedirect={`/backend/directory/organizations?flash=${encodeURIComponent(t('directory.organizations.flash.updated', 'Organization updated'))}&type=success`}
          extraActions={pathLabel ? (
            <span className="min-w-0 max-w-full wrap-anywhere text-xs text-muted-foreground">
              {t('directory.organizations.form.pathLabel', { path: pathLabel })}
            </span>
          ) : null}
          onSubmit={async (values) => {
            await submitUpdateOrganization({
              values: values as Record<string, unknown>,
              orgId: orgId ?? '',
              tenantId,
              originalParentId: typeof initialValues?.parentId === 'string' ? initialValues.parentId : null,
              messages: {
                orgIdRequired: t('directory.organizations.errors.orgIdRequired', 'Organization identifier is required'),
                nameTooLong: t('directory.organizations.errors.nameTooLong', 'Name must contain at most 200 characters'),
              },
            })
          }}
          onDelete={async () => {
            await deleteCrud('directory/organizations', orgId ?? '', {
              errorMessage: t('directory.organizations.errors.deleteFailed', 'Failed to delete organization'),
            })
          }}
          deleteRedirect={`/backend/directory/organizations?flash=${encodeURIComponent(t('directory.organizations.flash.deleted', 'Organization deleted'))}&type=success`}
        />
      </PageBody>
    </Page>
  )
}

type UpdateOrganizationPayload = {
  id: string
  name: string
  slug?: string | null
  isActive: boolean
  parentId?: string | null
  childIds?: string[]
  tenantId?: string | null
  customFields?: Record<string, unknown>
}

type UpdateOrganizationRequest = (payload: UpdateOrganizationPayload) => Promise<void>

const defaultUpdateOrganizationRequest: UpdateOrganizationRequest = async (payload) => {
  await updateCrud('directory/organizations', payload)
}

export async function submitUpdateOrganization(options: {
  values: Record<string, unknown>
  orgId: string
  tenantId: string | null
  originalChildIds?: string[]
  originalParentId?: string | null
  updateOrganization?: UpdateOrganizationRequest
  messages?: {
    orgIdRequired?: string
    nameTooLong?: string
  }
}): Promise<void> {
  const {
    values,
    orgId,
    tenantId,
    originalChildIds,
    originalParentId,
    updateOrganization = defaultUpdateOrganizationRequest,
    messages,
  } = options

  const payloadId = typeof values.id === 'string' && values.id.length ? values.id : orgId
  if (!payloadId) {
    const message = messages?.orgIdRequired ?? 'Organization identifier is required'
    throw createCrudFormError(message, { id: message })
  }

  if (typeof values.name === 'string' && values.name.length > 200) {
    const message = messages?.nameTooLong ?? '[internal] Organization name exceeds 200 characters'
    throw createCrudFormError(message, { name: message })
  }

  const customFields = collectCustomFieldValues(values)

  const submittedTenantId =
    typeof values.tenantId === 'string' && values.tenantId.trim().length
      ? values.tenantId.trim()
      : tenantId

  const payload: UpdateOrganizationPayload = {
    id: payloadId,
    name: typeof values.name === 'string' ? values.name : '',
    isActive: values.isActive !== false,
  }

  const parentId = typeof values.parentId === 'string' && values.parentId.length ? values.parentId : null
  if (originalParentId === undefined || parentId !== (originalParentId || null)) {
    payload.parentId = parentId
  }
  if (originalChildIds !== undefined) {
    payload.childIds = originalChildIds
  }

  if (typeof values.slug === 'string') {
    const trimmedSlug = values.slug.trim()
    payload.slug = trimmedSlug.length ? trimmedSlug : null
  }

  if (submittedTenantId !== undefined && submittedTenantId !== null) {
    payload.tenantId = submittedTenantId
  }
  if (Object.keys(customFields).length > 0) {
    payload.customFields = customFields
  }

  await updateOrganization(payload)
}
