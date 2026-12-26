'use client'

/**
 * Portal task detail + completion.
 *
 * `canComplete` comes from the API, not from anything this page computes: a
 * portal admin reading a company member's task gets `false` and sees the work
 * read-only. The completion route enforces the same answer independently, so
 * hiding the form is a courtesy and never the control.
 *
 * A host-owned task (issue #7179, `completion.surface: 'host'`) is finished in
 * its host module's own flow, so the generic form is never offered. The host
 * link is shown only when it is a portal path; otherwise the page says where the
 * work happens rather than linking a customer to a backend screen.
 */

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { PortalPageHeader } from '@open-mercato/ui/portal/components/PortalPageHeader'
import { PortalCard } from '@open-mercato/ui/portal/components/PortalCard'
import { usePortalAppEvent } from '@open-mercato/ui/portal/hooks/usePortalAppEvent'
import { PortalTaskForm, type PortalTaskFormValue } from '../../../../../components/portal/PortalTaskForm'
import { flattenTaskText } from '../../../../../lib/task-resolution'
import { readTaskCompletion, resolvePortalTaskCompletionHref } from '../../../../../lib/task-completion'
import { normalizeTaskFormSchema, readRequiredFormFields } from '../../../../../lib/task-form-schema'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

type PortalTaskDetail = {
  id: string
  taskName: string
  description: string | null
  status: string
  dueDate: string | null
  formSchema: unknown
  formData: unknown
  entityBindings: unknown[] | null
  completion?: unknown
}

type PortalTaskDetailResponse = {
  ok: boolean
  task?: PortalTaskDetail
  decisions?: Array<{ id: string; label: unknown }>
  formKey?: string | null
  canComplete?: boolean
  completionGuard?: { guardId: string; code: string; messageKey: string | null } | null
  error?: string
}

const OPEN_STATUSES = ['PENDING', 'IN_PROGRESS']

type Props = { params: { orgSlug: string; id: string } }

export default function PortalTaskDetailPage({ params }: Props) {
  const t = useT()
  const router = useRouter()

  const [detail, setDetail] = React.useState<PortalTaskDetailResponse | null>(null)
  const [notFound, setNotFound] = React.useState(false)
  const [values, setValues] = React.useState<Record<string, PortalTaskFormValue>>({})
  const [comments, setComments] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const submitPending = React.useRef(false)
  const [invalidFields, setInvalidFields] = React.useState<string[]>([])
  const [failure, setFailure] = React.useState<'load' | 'submit' | null>(null)

  const listHref = `/${params.orgSlug}/portal/tasks`

  // Depends on the id alone. The failure copy is translated at render rather
  // than stored, so a `t` that changes identity cannot re-run this effect.
  const load = React.useCallback(async () => {
    try {
      const { ok, status, result } = await apiCall<PortalTaskDetailResponse>(
        `/api/workflows/portal/tasks/${encodeURIComponent(params.id)}`,
      )
      if (status === 404) {
        setNotFound(true)
        return
      }
      if (!ok || !result?.ok) {
        setFailure('load')
        return
      }
      setNotFound(false)
      setFailure((current) => current === 'load' ? null : current)
      setDetail(result)
    } catch {
      setFailure('load')
    }
  }, [params.id])

  React.useEffect(() => {
    void load()
  }, [load])

  usePortalAppEvent('workflows.task.portal_assigned', () => {
    void load()
  }, [load])

  const task = detail?.task ?? null
  const decisions = React.useMemo(
    () =>
      (detail?.decisions ?? []).map((decision) => ({
        id: decision.id,
        label: flattenTaskText(decision.label as never) ?? decision.id,
      })),
    [detail?.decisions],
  )

  const handleSubmit = React.useCallback(
    async (decisionId?: string) => {
      if (!task || submitPending.current) return
      const missing = readRequiredFormFields(task.formSchema).filter((name) =>
        values[name] === undefined || values[name] === null)
      setInvalidFields(missing)
      if (missing.length) {
        setFailure('submit')
        return
      }
      submitPending.current = true
      setSubmitting(true)
      setFailure(null)
      try {
        const { ok, result } = await apiCall<{ ok: boolean; error?: string; invalidFields?: unknown }>(
          `/api/workflows/portal/tasks/${encodeURIComponent(task.id)}/complete`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              formData: values,
              ...(comments ? { comments } : {}),
              ...(decisionId ? { decisionId } : {}),
            }),
          },
        )

        if (!ok || !result?.ok) {
          const properties = normalizeTaskFormSchema(task.formSchema)?.properties ?? {}
          setInvalidFields(Array.isArray(result?.invalidFields)
            ? result.invalidFields.filter((name): name is string => typeof name === 'string' && Object.hasOwn(properties, name))
            : [])
          setFailure('submit')
          return
        }
        router.push(`/${params.orgSlug}/portal/tasks`)
      } catch (error) {
        reportTelemetryError(error, { module: 'workflows', code: 'workflows.portal_task_submit_failed' })
        setFailure('submit')
      } finally {
        submitPending.current = false
        setSubmitting(false)
      }
    },
    [task, values, comments, router, params.orgSlug],
  )

  if (notFound) {
    return (
      <div className="flex flex-col gap-6">
        <PortalPageHeader title={t('workflows.portal.tasks.detail.notFound', 'Task not available')} />
        <PortalCard>
          <p className="text-sm text-muted-foreground">
            {t(
              'workflows.portal.tasks.detail.notFoundBody',
              'This task is not available to you. It may have been completed or reassigned.',
            )}
          </p>
          <Link
            href={listHref}
            className="mt-4 inline-block text-sm font-medium underline underline-offset-4"
          >
            {t('workflows.portal.tasks.detail.back', 'Back to tasks')}
          </Link>
        </PortalCard>
      </div>
    )
  }

  if (failure === 'load') {
    return (
      <div role="alert" className="py-6 text-status-error-text">
        {t('workflows.portal.tasks.loadError', 'Could not load your tasks.')}
        <Link href={listHref} className="block underline">{t('workflows.portal.tasks.detail.back', 'Back to tasks')}</Link>
      </div>
    )
  }

  if (!detail || !task) {
    return (
      <div className="flex items-center justify-center py-20">
        <Spinner />
      </div>
    )
  }

  const isOpen = OPEN_STATUSES.includes(task.status)
  const canComplete = detail.canComplete === true && isOpen
  const hostOwned = readTaskCompletion(task.completion) !== null
  const hostHref = resolvePortalTaskCompletionHref(task.completion, params.orgSlug)

  return (
    <div className="flex flex-col gap-8">
      <PortalPageHeader
        label={t('workflows.portal.tasks.label', 'Your work')}
        title={task.taskName}
        description={task.description ?? undefined}
        action={
          <Badge variant="outline" className="text-overline">
            {t(`workflows.portal.tasks.status.${task.status}`, task.status)}
          </Badge>
        }
      />

      <PortalCard>
        {canComplete && hostOwned ? (
          <div
            data-testid="portal-task-host-completion"
            className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <p className="text-sm text-muted-foreground">
              {hostHref
                ? t(
                    'workflows.portal.tasks.detail.hostCompletion.description',
                    'This task is completed on its own page, not here. Open it to finish.',
                  )
                : t(
                    'workflows.portal.tasks.detail.hostCompletion.unavailable',
                    'This task is completed outside this portal, so there is nothing to submit here. Contact us if you are unsure how to proceed.',
                  )}
            </p>
            {hostHref ? (
              <Button asChild size="sm">
                <Link href={hostHref} data-testid="portal-task-host-completion-link">
                  {t('workflows.portal.tasks.detail.hostCompletion.open', 'Open to complete')}
                </Link>
              </Button>
            ) : null}
          </div>
        ) : canComplete ? (
          <PortalTaskForm
            taskId={task.id}
            taskName={task.taskName}
            formSchema={task.formSchema}
            formKey={detail.formKey ?? null}
            entityBindings={task.entityBindings}
            decisions={decisions}
            values={values}
            comments={comments}
            submitting={submitting}
            onFieldChange={(name, value) => setValues((current) => ({ ...current, [name]: value }))}
            onValuesChange={setValues}
            onCommentsChange={setComments}
            onSubmit={handleSubmit}
          />
        ) : (
          <p
            className="text-sm text-muted-foreground"
            data-testid={isOpen && detail.completionGuard ? 'portal-task-completion-guard' : 'portal-task-read-only'}
            data-guard-code={isOpen && detail.completionGuard ? detail.completionGuard.code : undefined}
          >
            {isOpen && detail.completionGuard
              ? t(
                  detail.completionGuard.messageKey ?? 'workflows.portal.tasks.detail.completionGuard',
                  t(
                    'workflows.portal.tasks.detail.completionGuard',
                    'This task cannot be completed yet because a precondition is not met.',
                  ),
                )
              : isOpen
              ? t(
                  'workflows.portal.tasks.detail.readOnly',
                  'You can see this task because it belongs to your company. Only the person it is assigned to can complete it.',
                )
              : t('workflows.portal.tasks.detail.closed', 'This task is already finished.')}
          </p>
        )}

        {failure ? (
          <p role="alert" className="mt-4 text-sm text-status-error-text">
            {invalidFields.length
              ? t('workflows.portal.tasks.invalidFields', 'Check the following fields: {fields}.', {
                  fields: invalidFields.map((name) => normalizeTaskFormSchema(task?.formSchema)?.properties?.[name]?.title || name).join(', '),
                })
              : t('workflows.portal.tasks.submitError', 'Could not submit this task.')}
          </p>
        ) : null}
      </PortalCard>

      <Link href={listHref} className="text-sm font-medium underline underline-offset-4">
        {t('workflows.portal.tasks.detail.back', 'Back to tasks')}
      </Link>
    </div>
  )
}
