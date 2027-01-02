"use client"
import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { E } from '#generated/entities.ids.generated'
import { OrganizationSelect } from '@open-mercato/core/modules/directory/components/OrganizationSelect'
import { TenantSelect } from '@open-mercato/core/modules/directory/components/TenantSelect'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { CrudForm, type CrudField, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { collectCustomFieldValues } from '@open-mercato/ui/backend/utils/customFieldValues'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { type OrganizationTreeNode } from '@open-mercato/core/modules/directory/lib/tree'

type TreeResponse = {
  items: OrganizationTreeNode[]
}

type TreeStatus = 'loading' | 'ready' | 'error'

type ChildTreeSelectProps = {
  nodes: OrganizationTreeNode[]
  status: TreeStatus
  value: string[]
  onChange: (vals: string[]) => void
}

function ChildTreeSelect({ nodes, status, value, onChange }: ChildTreeSelectProps) {
  const t = useT()
  const selected = React.useMemo(() => new Set(value), [value])
  const handleToggle = React.useCallback((id: string) => {
    const next = new Set(value)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    onChange(Array.from(next))
  }, [value, onChange])

  if (status === 'loading') {
    return (
      <div className="inline-flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner size="sm" />
        <span>{t('organizationSelect.loading', 'Loading organizations…')}</span>
      </div>
    )
  }

  if (status === 'error') {
    return (
      <div role="alert" className="text-sm text-status-error-text">
        {t('directory.organizations.list.error.load', 'Failed to load organizations')}
      </div>
    )
  }

  if (!nodes.length) {
    return (
      <div className="text-sm text-muted-foreground">
        {t('directory.organizations.form.children.empty', 'No organizations available to assign.')}
      </div>
    )
  }

  return (
    <div className="rounded border px-3 py-2 max-h-64 overflow-auto space-y-2">
      <TreeCheckboxGroup nodes={nodes} selected={selected} onToggle={handleToggle} level={0} />
    </div>
  )
}

function TreeCheckboxGroup({ nodes, selected, onToggle, level }: { nodes: OrganizationTreeNode[]; selected: Set<string>; onToggle: (id: string) => void; level: number }) {
  return (
    <div className={level === 0 ? 'space-y-1' : 'space-y-1 pl-5'}>
      {nodes.map((node) => (
        <div key={node.id} className="space-y-1">
          <label className="inline-flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 mt-0.5"
              checked={selected.has(node.id)}
              onChange={() => onToggle(node.id)}
            />
            <span>{node.name}</span>
          </label>
          {node.children?.length ? (
            <TreeCheckboxGroup nodes={node.children} selected={selected} onToggle={onToggle} level={level + 1} />
          ) : null}
        </div>
      ))}
    </div>
  )
}

export default function CreateOrganizationPage() {
  const [tree, setTree] = React.useState<OrganizationTreeNode[]>([])
  const [treeStatus, setTreeStatus] = React.useState<TreeStatus>('loading')
  const [actorIsSuperAdmin, setActorIsSuperAdmin] = React.useState(false)
  const [selectedTenantId, setSelectedTenantId] = React.useState<string | null>(null)
  const scopeVersion = useOrganizationScopeVersion()
  const treeRequestIdRef = React.useRef(0)
  const t = useT()

  React.useEffect(() => {
    const controller = new AbortController()
    let active = true
    async function loadActorRole() {
      try {
        const call = await apiCall<{ isSuperAdmin?: boolean }>(
          '/api/auth/roles?page=1&pageSize=1',
          {
            signal: controller.signal,
            headers: { 'x-om-forbidden-redirect': '0' },
          },
        )
        if (!active || controller.signal.aborted) return
        setActorIsSuperAdmin(Boolean(call.ok && call.result?.isSuperAdmin))
      } catch (error) {
        if (!active || controller.signal.aborted) return
        reportTelemetryError(error, {
          module: 'directory',
          code: 'directory.actor_role_check_failed',
        })
        setActorIsSuperAdmin(false)
      }
    }
    void loadActorRole()
    return () => {
      active = false
      controller.abort()
    }
  }, [scopeVersion])

  const activeTreeTenantId = actorIsSuperAdmin ? selectedTenantId : null

  React.useEffect(() => {
    const requestId = ++treeRequestIdRef.current
    const controller = new AbortController()
    let active = true
    setTree((prev) => (prev.length > 0 ? [] : prev))
    setTreeStatus('loading')

    async function loadTree() {
      const params = new URLSearchParams({ view: 'tree', includeInactive: 'true' })
      if (activeTreeTenantId) params.set('tenantId', activeTreeTenantId)
      try {
        const call = await apiCall<TreeResponse>(
          `/api/directory/organizations?${params.toString()}`,
          { signal: controller.signal },
        )
        if (!active || controller.signal.aborted || treeRequestIdRef.current !== requestId) {
          return
        }
        if (!call.ok) {
          setTree([])
          setTreeStatus('error')
          return
        }
        const items = Array.isArray(call.result?.items) ? call.result.items : []
        setTree(items)
        setTreeStatus('ready')
      } catch (error) {
        if (!active || controller.signal.aborted || treeRequestIdRef.current !== requestId) {
          return
        }
        reportTelemetryError(error, {
          module: 'directory',
          code: 'directory.organizations_tree_load_failed',
        })
        setTree([])
        setTreeStatus('error')
      }
    }

    void loadTree()
    return () => {
      active = false
      controller.abort()
    }
  }, [activeTreeTenantId, scopeVersion])

  const fields = React.useMemo<CrudField[]>(() => [
    ...(actorIsSuperAdmin ? [
      {
        id: 'tenantId',
        label: t('directory.organizations.form.field.tenant', 'Tenant'),
        type: 'custom',
        required: true,
        component: ({ value, setValue, setFormValue }) => (
          <TenantSelect
            id="tenantId"
            value={typeof value === 'string' ? value : selectedTenantId}
            onChange={(next) => {
              const normalized = typeof next === 'string' && next.trim().length > 0 ? next.trim() : null
              if (normalized !== selectedTenantId) {
                setFormValue?.('parentId', '')
                setFormValue?.('childIds', [])
              }
              setSelectedTenantId(normalized)
              setValue(normalized)
            }}
            includeEmptyOption
            emptyOptionLabel={t('directory.organizations.form.tenant.select', 'Select tenant')}
            className="w-full h-9 rounded border px-2 text-sm"
          />
        ),
      } as CrudField,
    ] : []),
    { id: 'name', label: t('directory.organizations.form.field.name', 'Name'), type: 'text', required: true },
    {
      id: 'slug',
      label: t('directory.organizations.form.field.slug', 'Slug'),
      type: 'text',
      description: t('directory.organizations.form.field.slug.description', 'URL-safe identifier used for the customer portal (lowercase letters, numbers, hyphens, underscores). Generated from the name when left blank.'),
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
          nodes={tree}
          fetchOnMount={false}
          disabled={treeStatus !== 'ready'}
          includeEmptyOption
          emptyOptionLabel={t('directory.organizations.form.rootOption', '— Root level —')}
          className="w-full h-9 rounded border px-2 text-sm"
        />
      ),
    },
    {
      id: 'childIds',
      label: t('directory.organizations.form.field.children', 'Children'),
      type: 'custom',
      component: ({ value, setValue }) => (
        <ChildTreeSelect
          nodes={tree}
          status={treeStatus}
          value={Array.isArray(value) ? value : []}
          onChange={(vals) => setValue(vals)}
        />
      ),
    },
    { id: 'isActive', label: t('directory.organizations.form.field.isActive', 'Active'), type: 'checkbox' },
  ], [actorIsSuperAdmin, selectedTenantId, t, tree, treeStatus])

  const detailFields = React.useMemo(() => (
    actorIsSuperAdmin
      ? ['tenantId', 'name', 'slug', 'parentId', 'childIds', 'isActive']
      : ['name', 'slug', 'parentId', 'childIds', 'isActive']
  ), [actorIsSuperAdmin])

  const groups: CrudFormGroup[] = React.useMemo(() => ([
    { id: 'details', title: t('directory.organizations.form.group.details', 'Details'), column: 1, fields: detailFields },
    { id: 'custom', title: t('directory.organizations.form.group.customFields', 'Custom Data'), column: 2, kind: 'customFields' },
  ]), [detailFields, t])
  const formTitle = t('directory.nav.organizations.create', 'Create Organization')
  const successMessage = encodeURIComponent(t('directory.organizations.flash.created', 'Organization created'))

  return (
    <Page>
      <PageBody>
        <CrudForm
          title={formTitle}
          titleHeadingLevel={1}
          backHref="/backend/directory/organizations"
          fields={fields}
          groups={groups}
          entityId={E.directory.organization}
          initialValues={{ tenantId: selectedTenantId ?? null, name: '', slug: '', parentId: '', childIds: [], isActive: true }}
          submitLabel={t('directory.organizations.form.action.create', 'Create')}
          cancelHref="/backend/directory/organizations"
          successRedirect={`/backend/directory/organizations?flash=${successMessage}&type=success`}
          onSubmit={async (values) => {
            await submitCreateOrganization({
              values: values as Record<string, unknown>,
              actorIsSuperAdmin,
              selectedTenantId,
              messages: {
                tenantRequired: t('directory.organizations.errors.tenantRequired', 'Tenant selection is required for super administrators'),
                nameTooLong: t('directory.organizations.errors.nameTooLong', 'Name must contain at most 200 characters'),
              },
            })
          }}
        />
      </PageBody>
    </Page>
  )
}

type CreateOrganizationPayload = {
  name: string
  slug?: string | null
  isActive: boolean
  parentId: string | null
  childIds: string[]
  tenantId?: string
  customFields?: Record<string, unknown>
}

type CreateOrganizationRequest = (payload: CreateOrganizationPayload) => Promise<void>

async function defaultCreateOrganizationRequest(payload: CreateOrganizationPayload) {
  await createCrud('directory/organizations', payload)
}

export async function submitCreateOrganization(options: {
  values: Record<string, unknown>
  actorIsSuperAdmin: boolean
  selectedTenantId: string | null
  createOrganization?: CreateOrganizationRequest
  messages?: {
    tenantRequired?: string
    nameTooLong?: string
  }
}): Promise<void> {
  const {
    values,
    actorIsSuperAdmin,
    selectedTenantId,
    createOrganization = defaultCreateOrganizationRequest,
    messages,
  } = options

  if (typeof values.name === 'string' && values.name.length > 200) {
    const message = messages?.nameTooLong ?? '[internal] Organization name exceeds 200 characters'
    throw createCrudFormError(message, { name: message })
  }

  const customFields = collectCustomFieldValues(values)

  const tenantValue =
    typeof values.tenantId === 'string' && values.tenantId.trim().length
      ? values.tenantId.trim()
      : selectedTenantId

  if (actorIsSuperAdmin && !tenantValue) {
    const message = messages?.tenantRequired ?? 'Tenant selection is required for super administrators'
    throw createCrudFormError(message, {
      tenantId: message,
    })
  }

  const payload: CreateOrganizationPayload = {
    name: typeof values.name === 'string' ? values.name : '',
    isActive: values.isActive !== false,
    parentId: typeof values.parentId === 'string' && values.parentId.length
      ? values.parentId
      : null,
    childIds: Array.isArray(values.childIds) ? values.childIds.filter((id): id is string => typeof id === 'string') : [],
  }

  if (typeof values.slug === 'string') {
    const trimmedSlug = values.slug.trim()
    if (trimmedSlug.length) payload.slug = trimmedSlug
  }

  if (tenantValue) payload.tenantId = tenantValue
  if (Object.keys(customFields).length > 0) payload.customFields = customFields

  await createOrganization(payload)
}
