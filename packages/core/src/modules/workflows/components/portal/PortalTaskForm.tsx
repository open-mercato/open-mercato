'use client'

/**
 * The portal's task form.
 *
 * `components/mobile/MobileTaskForm.tsx` is the LAYOUT reference — it is a
 * backoffice component, it takes a backoffice `UserTaskResponse` and renders
 * backoffice chrome, so it is read and not imported. What is shared is the part
 * that must not diverge: the schema normalizer (`lib/task-form-schema.ts`) and
 * the external renderer registry (`lib/task-form-registry.ts`), so a form
 * authored once renders the same fields on both surfaces.
 *
 * Mobile-first: one column, full-width controls, stacked actions; the two-column
 * arrangement is the `sm:` enhancement, not the base.
 */

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Label } from '@open-mercato/ui/primitives/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { normalizeTaskFormSchema } from '../../lib/task-form-schema'
import { resolveTaskForm } from '../../lib/task-form-registry'
import type { JsonSchemaField } from '../../data/types'

export type PortalTaskFormValue = string | number | boolean

export type PortalTaskDecision = { id: string; label: string }

export type PortalTaskFieldErrors = {
  kind: 'required' | 'invalid'
  names: string[]
  focus: boolean
}

export type PortalTaskFormProps = {
  taskId: string
  taskName: string
  formSchema: unknown
  formKey: string | null
  entityBindings: unknown[] | null
  decisions: PortalTaskDecision[]
  values: Record<string, PortalTaskFormValue>
  comments: string
  submitting: boolean
  fieldErrors?: PortalTaskFieldErrors | null
  onFieldChange: (name: string, value: PortalTaskFormValue) => void
  onValuesChange: (values: Record<string, PortalTaskFormValue>) => void
  onCommentsChange: (value: string) => void
  onSubmit: (decisionId?: string) => void
}

function RequiredMark({ required }: { required: boolean }) {
  const t = useT()
  if (!required) return null
  return (
    <span className="ml-1 text-status-error-text" aria-label={t('workflows.portal.tasks.form.required', 'Required')}>
      *
    </span>
  )
}

export function PortalTaskForm(props: PortalTaskFormProps) {
  const t = useT()
  const {
    taskId,
    taskName,
    formSchema,
    formKey,
    entityBindings,
    decisions,
    values,
    comments,
    submitting,
    fieldErrors,
    onFieldChange,
    onValuesChange,
    onCommentsChange,
    onSubmit,
  } = props

  const schema = React.useMemo(() => normalizeTaskFormSchema(formSchema), [formSchema])
  const required = schema?.required ?? []
  const resolution = React.useMemo(() => resolveTaskForm(formKey), [formKey])
  const formRef = React.useRef<HTMLFormElement>(null)
  const errorPrefix = React.useId()

  React.useEffect(() => {
    if (!fieldErrors?.focus || submitting) return
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-portal-form-error]')?.focus()
  }, [fieldErrors, submitting])

  const handleSubmit = React.useCallback(
    (event: React.FormEvent) => {
      event.preventDefault()
      // A step that offers named outcomes must not also offer an unnamed one, or
      // the recorded decision becomes optional.
      if (!submitting && decisions.length === 0) onSubmit()
    },
    [decisions.length, onSubmit, submitting],
  )

  const validationMessage = (label: string) => fieldErrors?.kind === 'required'
    ? t('workflows.tasks.detail.validation.requiredField', '{field} is required.', { field: label })
    : t('workflows.portal.tasks.form.invalidField', 'Check the value for {field}.', { field: label })

  const renderField = (name: string, field: JsonSchemaField, index: number) => {
    const label = field.title || name
    const isRequired = required.includes(name)
    const raw = values[name]
    const options = Array.isArray(field.enum) ? field.enum : null
    const errorId = fieldErrors?.names.includes(name) ? `${errorPrefix}-error-${index}` : undefined
    const accessibility = {
      'aria-required': isRequired || undefined,
      'aria-invalid': errorId ? true : undefined,
      'aria-describedby': errorId,
    }
    const error = errorId ? (
      <p role="alert" id={errorId} className="text-sm text-status-error-text">{validationMessage(label)}</p>
    ) : null

    if (options?.length) {
      return (
        <div key={name} className="flex flex-col gap-2">
          <Label htmlFor={name}>
            {label}
            <RequiredMark required={isRequired} />
          </Label>
          <Select
            value={typeof raw === 'string' ? raw : ''}
            onValueChange={(value) => onFieldChange(name, value)}
            disabled={submitting}
          >
            <SelectTrigger id={name} className="w-full" {...accessibility}>
              <SelectValue placeholder={t('workflows.portal.tasks.form.select', 'Select…')} />
            </SelectTrigger>
            <SelectContent>
              {options.map((option) => (
                <SelectItem key={String(option)} value={String(option)}>
                  {String(option)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {error}
          {field.description ? (
            <p className="text-sm text-muted-foreground">{field.description}</p>
          ) : null}
        </div>
      )
    }

    if (field.type === 'boolean') {
      return (
        <div key={name} className="flex items-start gap-3">
          <Checkbox
            id={name}
            {...accessibility}
            checked={raw === true}
            onCheckedChange={(checked) => onFieldChange(name, checked === true)}
            disabled={submitting}
            className="mt-0.5"
          />
          <div className="flex flex-col gap-2">
            <Label htmlFor={name} className="font-normal">
              {label}
              <RequiredMark required={isRequired} />
              {field.description ? (
                <span className="mt-0.5 block text-sm text-muted-foreground">{field.description}</span>
              ) : null}
            </Label>
            {error}
          </div>
        </div>
      )
    }

    const isLongText = field.type === 'string' && (field.description ?? '').length > 0 && !field.format

    return (
      <div key={name} className="flex flex-col gap-2">
        <Label htmlFor={name}>
          {label}
          <RequiredMark required={isRequired} />
        </Label>
        {isLongText ? (
          <Textarea
            id={name}
            {...accessibility}
            value={typeof raw === 'boolean' ? '' : (raw ?? '')}
            onChange={(event) => onFieldChange(name, event.target.value)}
            disabled={submitting}
            rows={4}
          />
        ) : (
          <Input
            id={name}
            {...accessibility}
            type={field.type === 'number' || field.type === 'integer' ? 'number' : 'text'}
            value={typeof raw === 'boolean' ? '' : (raw ?? '')}
            onChange={(event) =>
              onFieldChange(
                name,
                (field.type === 'number' || field.type === 'integer') && event.target.value !== ''
                  ? Number(event.target.value)
                  : event.target.value,
              )
            }
            disabled={submitting}
          />
        )}
        {error}
        {field.description && !isLongText ? (
          <p className="text-sm text-muted-foreground">{field.description}</p>
        ) : null}
      </div>
    )
  }

  const properties = schema?.properties ?? {}
  const fieldNames = Object.keys(properties)

  return (
    <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-6">
      {resolution.kind === 'missing' ? (
        // The author asked for a renderer nobody loaded. Falling back silently
        // would render a form that is not the one they designed, and the person
        // who can notice is the one looking at the screen — so say it out loud.
        <div
          role="status"
          className="rounded-lg border border-status-warning-border bg-status-warning-bg p-4 text-sm text-status-warning-text"
        >
          {t(
            'workflows.portal.tasks.form.rendererMissing',
            'This task asks for the "{formKey}" form, which is not available here. The standard form is shown instead.',
            { formKey: resolution.formKey },
          )}
        </div>
      ) : null}

      {resolution.kind === 'registered' && fieldErrors ? (
        <div role="alert" tabIndex={-1} data-portal-form-error className="text-sm text-status-error-text">
          {fieldNames.filter(name => fieldErrors.names.includes(name)).map(name => (
            <p key={name}>{validationMessage(properties[name]?.title || name)}</p>
          ))}
        </div>
      ) : null}

      {resolution.kind === 'registered' ? (
        <resolution.entry.Renderer
          context={{
            taskId,
            taskName,
            formKey: resolution.entry.formKey,
            formSchema,
            entityBindings,
            decisions: decisions.map((decision) => ({ id: decision.id })),
            values,
            disabled: submitting,
          }}
          onChange={(next) => onValuesChange(next as Record<string, PortalTaskFormValue>)}
        />
      ) : (
        <div className="flex flex-col gap-5">
          {fieldNames.length > 0 ? (
            fieldNames.map((name, index) => renderField(name, properties[name] as JsonSchemaField, index))
          ) : (
            <p className="text-sm text-muted-foreground">
              {t(
                'workflows.portal.tasks.form.noFields',
                'This task has nothing to fill in — confirm it below when you are done.',
              )}
            </p>
          )}
        </div>
      )}

      <div className="flex flex-col gap-2">
        <Label htmlFor="portal-task-comments">
          {t('workflows.portal.tasks.form.comments', 'Comments')}
        </Label>
        <Textarea
          id="portal-task-comments"
          value={comments}
          onChange={(event) => onCommentsChange(event.target.value)}
          disabled={submitting}
          rows={3}
          placeholder={t('workflows.portal.tasks.form.commentsPlaceholder', 'Anything to add? (optional)')}
        />
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {decisions.length > 0 ? (
          decisions.map((decision) => (
            <Button
              key={decision.id}
              type="button"
              disabled={submitting}
              onClick={() => onSubmit(decision.id)}
              className="w-full sm:w-auto"
            >
              {decision.label}
            </Button>
          ))
        ) : (
          <Button type="submit" disabled={submitting} className="w-full sm:w-auto">
            {submitting
              ? t('workflows.portal.tasks.form.submitting', 'Submitting…')
              : t('workflows.portal.tasks.form.submit', 'Complete task')}
          </Button>
        )}
      </div>
    </form>
  )
}
