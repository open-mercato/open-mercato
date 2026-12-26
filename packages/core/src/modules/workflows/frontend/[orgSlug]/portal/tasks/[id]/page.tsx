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
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { PortalPageHeader } from '@open-mercato/ui/portal/components/PortalPageHeader'
import { PortalCard } from '@open-mercato/ui/portal/components/PortalCard'
import { usePortalAppEvent } from '@open-mercato/ui/portal/hooks/usePortalAppEvent'
import { PortalTaskForm, type PortalTaskFieldErrors, type PortalTaskFormValue } from '../../../../../components/portal/PortalTaskForm'
import { normalizeTaskFormSchema, readRequiredFormFields } from '../../../../../lib/task-form-schema'
import { flattenTaskText } from '../../../../../lib/task-resolution'
import { readTaskCompletion, resolvePortalTaskCompletionHref } from '../../../../../lib/task-completion'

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

type CompletionResponse = {
  ok: boolean
  code?: string
  guardId?: string
  invalidFields?: unknown
}

function isMissing(values: Record<string, PortalTaskFormValue>, name: string): boolean {
  // Match validateFormData: a supplied empty string, false or zero counts as present.
  return !Object.hasOwn(values, name) || values[name] == null
}

type Props = { params: { orgSlug: string; id: string } }

export default function PortalTaskDetailPage({ params }: Props) {
  const t = useT()
  const router = useRouter()

  const [detail, setDetail] = React.useState<PortalTaskDetailResponse | null>(null)
  const [notFound, setNotFound] = React.useState(false)
  const [values, setValues] = React.useState<Record<string, PortalTaskFormValue>>({})
  const [comments, setComments] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const pendingSubmit = React.useRef(false)
  const [fieldErrors, setFieldErrors] = React.useState<PortalTaskFieldErrors | null>(null)
  const [failure, setFailure] = React.useState<'load' | 'submit' | 'invalidForm' | 'decision' | 'blocked' | null>(null)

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

  function updateValues(next: Record<string, PortalTaskFormValue>) {
    setValues(next)
    if (failure === 'invalidForm') setFailure(null)
    if (!fieldErrors) return
    const remaining = fieldErrors.names.filter(name =>
      fieldErrors.kind === 'required' ? isMissing(next, name) : Object.is(values[name], next[name]),
    )
    if (remaining.length !== fieldErrors.names.length) {
      setFieldErrors(remaining.length ? { ...fieldErrors, names: remaining, focus: false } : null)
    }
  }

  const handleSubmit = React.useCallback(
    async (decisionId?: string) => {
      if (!task || pendingSubmit.current) return
      setFailure(null)
      const schema = normalizeTaskFormSchema(task.formSchema)
      const names = Object.keys(schema?.properties ?? {})
      const required = new Set(readRequiredFormFields(schema))
      const missing = names.filter(name => required.has(name) && isMissing(values, name))
      if (missing.length) {
        setFieldErrors({ kind: 'required', names: missing, focus: true })
        return
      }

      pendingSubmit.current = true
      setSubmitting(true)
      setFieldErrors(null)
      try {
        const { ok, status, result } = await apiCall<CompletionResponse>(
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
          // Only the task's own schema supplies field labels. Never display raw
          // response messages, unrecognized field names or submitted values.
          if (status === 404 || (status === 409 && !result?.guardId)) {
            setNotFound(true)
          } else if (status === 409) {
            setFailure('blocked')
          } else if (status === 400 || status === 422) {
            const rejected = result?.invalidFields
            const invalid = Array.isArray(rejected) ? names.filter(name => rejected.includes(name)) : []
            if (invalid.length) setFieldErrors({ kind: 'invalid', names: invalid, focus: true })
            else setFailure(result?.code === 'UNKNOWN_DECISION' ? 'decision' : 'invalidForm')
          } else {
            setFailure('submit')
          }
          return
        }
        router.push(`/${params.orgSlug}/portal/tasks`)
      } catch (error) {
        reportTelemetryError(error, { module: 'workflows', code: 'workflows.portal_task_submit_failed' })
        setFailure('submit')
      } finally {
        pendingSubmit.current = false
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
            fieldErrors={fieldErrors}
            onFieldChange={(name, value) => updateValues({ ...values, [name]: value })}
            onValuesChange={updateValues}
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
            {failure === 'invalidForm'
              ? t('workflows.portal.tasks.form.review', 'Check your answers and try again.')
              : failure === 'decision'
              ? t('workflows.portal.tasks.form.decisionUnavailable', 'This choice is no longer available. Reload the task and choose again.')
              : failure === 'blocked'
              ? t('workflows.portal.tasks.detail.completionGuard', 'This task cannot be completed yet because a precondition is not met.')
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
