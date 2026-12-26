"use client"

import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import * as React from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { ErrorMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { extractCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields-client'
import { buildResourceTypePayload, ResourceTypeCrudForm, type ResourceTypeFormValues } from '@open-mercato/core/modules/resources/components/ResourceTypeCrudForm'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('resources').child({ component: 'resource-types-edit-page' })

type ResourceTypesResponse = {
  items?: Array<Record<string, unknown>>
}

export default function ResourcesResourceTypeEditPage({ params }: { params?: { id?: string } }) {
  const resourceTypeId = params?.id ?? ''
  const t = useT()
  const router = useRouter()
  const pathname = usePathname()
  const [initialValues, setInitialValues] = React.useState<ResourceTypeFormValues | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const [resourceCount, setResourceCount] = React.useState(0)

  React.useEffect(() => {
    if (!resourceTypeId) return
    let cancelled = false
    async function load() {
      setLoading(true)
      setInitialValues(null)
      setError(null)
      setIsNotFound(false)
      try {
        const payload = await readApiResultOrThrow<ResourceTypesResponse>(
          `/api/resources/resource-types?ids=${encodeURIComponent(resourceTypeId)}&page=1&pageSize=1&withResourceCounts=true`,
          undefined,
          { errorMessage: t('resources.resourceTypes.errors.load', 'Failed to load resource types.') },
        )
        const item = Array.isArray(payload.items) ? payload.items[0] : null
        if (!item) {
          if (!cancelled) setIsNotFound(true)
          return
        }
        if (!cancelled) {
          const customValues = extractCustomFieldValues(item)
          setInitialValues({
            id: typeof item.id === 'string' ? item.id : resourceTypeId,
            name: typeof item.name === 'string' ? item.name : '',
            description: typeof item.description === 'string' ? item.description : '',
            appearance: {
              icon: typeof item.appearanceIcon === 'string'
                ? item.appearanceIcon
                : typeof item.appearance_icon === 'string'
                  ? item.appearance_icon
                  : null,
              color: typeof item.appearanceColor === 'string'
                ? item.appearanceColor
                : typeof item.appearance_color === 'string'
                  ? item.appearance_color
                : null,
            },
            updatedAt: typeof item.updatedAt === 'string'
              ? item.updatedAt
              : typeof item.updated_at === 'string'
                ? item.updated_at
                : null,
            ...customValues,
          })
          setResourceCount(typeof item.resourceCount === 'number'
            ? item.resourceCount
            : typeof item.resource_count === 'number'
              ? item.resource_count
              : 0)
        }
      } catch (err) {
        reportTelemetryError(err, { module: 'resources', code: 'resources.type_detail_failed' })
        logger.error('Failed to load resource types', { err })
        if (!cancelled) setError(t('resources.resourceTypes.errors.load', 'Failed to load resource types.'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [resourceTypeId, t])

  const handleSubmit = React.useCallback(async (values: ResourceTypeFormValues) => {
    if (!resourceTypeId) return
    const payload = buildResourceTypePayload(values, { id: resourceTypeId })
    await updateCrud('resources/resource-types', payload, {
      errorMessage: t('resources.resourceTypes.errors.save', 'Failed to save resource type.'),
    })
    flash(t('resources.resourceTypes.messages.saved', 'Resource type saved.'), 'success')
    router.push('/backend/resources/resource-types')
  }, [resourceTypeId, router, t])

  const handleDelete = React.useCallback(async () => {
    if (!resourceTypeId) return
    if (resourceCount > 0) {
      flash(t('resources.resourceTypes.errors.deleteAssigned', 'Resource type has assigned resources.'), 'error')
      return
    }
    await deleteCrud('resources/resource-types', resourceTypeId, {
      errorMessage: t('resources.resourceTypes.errors.delete', 'Failed to delete resource type.'),
    })
    flash(t('resources.resourceTypes.messages.deleted', 'Resource type deleted.'), 'success')
    router.push('/backend/resources/resource-types')
  }, [resourceCount, resourceTypeId, router, t])

  // Publish page-load record context to the AppShell-owned `backend:record:current`
  // mount so the enterprise record_locks widget resolves `resources.resourceType` + id
  // explicitly. The resourceKind mirrors the ResourceTypeCrudForm `versionHistory` so the
  // held lock matches the save-time conflict surface for the same resource type.
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'resources.resourceType',
      resourceId: resourceTypeId || null,
      updatedAt: initialValues?.updatedAt ?? null,
      data: initialValues as Record<string, unknown> | null,
      path: pathname,
    }),
  )

  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('resources.resourceTypes.errors.notFound', 'Resource type not found.')}
            backHref="/backend/resources/resource-types"
            backLabel={t('resources.resourceTypes.actions.backToList', 'Back to resource types')}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        {error ? (
          <ErrorMessage label={error} />
        ) : null}
        {/* optimistic-lock: ResourceTypeCrudForm forwards optimisticLockUpdatedAt from initialValues.updatedAt (auto-derives the header on save + delete). */}
        <ResourceTypeCrudForm
          mode="edit"
          initialValues={initialValues ?? { id: resourceTypeId, name: '', description: '', appearance: { icon: null, color: null } }}
          isLoading={loading}
          onSubmit={handleSubmit}
          onDelete={handleDelete}
          deleteVisible={resourceCount === 0}
        />
      </PageBody>
    </Page>
  )
}
