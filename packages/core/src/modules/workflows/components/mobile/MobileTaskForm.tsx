'use client'

import * as React from 'react'
import Link from 'next/link'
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
import { Separator } from '@open-mercato/ui/primitives/separator'
import { JsonDisplay } from '@open-mercato/ui/backend/JsonDisplay'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import type { UserTaskDecision, UserTaskResponse, UserTaskStatus, JsonSchemaField } from '../../data/types'
import { flattenTaskText } from '../../lib/task-resolution'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'

interface MobileTaskFormProps {
  task: UserTaskResponse
  formData: Record<string, string | number | boolean>
  comments: string
  submitting: boolean
  isCompletable: boolean
  isOverdue: boolean | null | undefined
  onFieldChange: (fieldName: string, value: string | number | boolean) => void
  onCommentsChange: (value: string) => void
  onSubmit: (e: React.FormEvent) => void
  onCancel: () => void
  getStatusBadgeClass: (status: UserTaskStatus) => string
  /**
   * Decision buttons authored on the step (spec §6.2). When present they REPLACE
   * the generic "Complete" button: a step that offers named outcomes must not
   * also offer an unnamed one, or the recorded decision becomes optional.
   */
  decisions?: UserTaskDecision[]
  onDecision?: (decisionId: string) => void
  /**
   * Whether core offers its generic form here (issue #7179). `false` when a host
   * module owns completion: the form is withheld while the task stays active, and
   * the page renders the host notice instead. Separate from `isCompletable`, which
   * is about the task's lifecycle and the caller — a host task is not "already
   * completed or cancelled" just because core does not complete it.
   */
  offerCompletion?: boolean
}

export function MobileTaskForm({
  task,
  formData,
  comments,
  submitting,
  isCompletable,
  isOverdue,
  onFieldChange,
  onCommentsChange,
  onSubmit,
  onCancel,
  getStatusBadgeClass,
  decisions,
  onDecision,
  offerCompletion = true,
}: MobileTaskFormProps) {
  const t = useT()
  const locale = useLocale()
  const lifecycleOpen = task.status === 'PENDING' || task.status === 'IN_PROGRESS'
  const showCannotComplete = !isCompletable && (offerCompletion || !lifecycleOpen)
  const showForm = isCompletable && offerCompletion

  const fieldValue = (fieldName: string): string | number => {
    const val = formData[fieldName]
    if (val == null || val === false) return ''
    if (typeof val === 'boolean') return ''
    return val
  }

  const renderFormField = (fieldName: string, fieldSchema: JsonSchemaField) => {
    const fieldType = fieldSchema.type || 'string'
    const fieldTitle = fieldSchema.title || fieldName
    const fieldDescription = fieldSchema.description
    const required = task.formSchema?.required?.includes(fieldName) || false
    const enumValues = fieldSchema.enum

    if (enumValues && Array.isArray(enumValues)) {
      return (
        <div key={fieldName} className="space-y-2">
          <Label htmlFor={fieldName}>
            {fieldTitle}
            {required && <span className="text-status-error-text ml-1">*</span>}
          </Label>
          {fieldDescription && <p className="text-xs text-muted-foreground">{fieldDescription}</p>}
          <Select
            value={fieldValue(fieldName) ? String(fieldValue(fieldName)) : undefined}
            onValueChange={(value) => onFieldChange(fieldName, value ?? '')}
          >
            <SelectTrigger id={fieldName} size="lg" aria-required={required}>
              <SelectValue placeholder={t('workflows.tasks.detail.form.selectOption')} />
            </SelectTrigger>
            <SelectContent>
              {enumValues.map((value: string) => (
                <SelectItem key={value} value={value}>{value}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )
    }

    switch (fieldType) {
      case 'string':
        if (fieldSchema.maxLength && fieldSchema.maxLength > 200) {
          return (
            <div key={fieldName} className="space-y-2">
              <Label htmlFor={fieldName}>
                {fieldTitle}
                {required && <span className="text-status-error-text ml-1">*</span>}
              </Label>
              {fieldDescription && <p className="text-xs text-muted-foreground">{fieldDescription}</p>}
              <Textarea
                id={fieldName}
                value={fieldValue(fieldName)}
                onChange={(e) => onFieldChange(fieldName, e.target.value)}
                required={required}
                rows={4}
                className="text-base"
              />
            </div>
          )
        }
        return (
          <div key={fieldName} className="space-y-2">
            <Label htmlFor={fieldName}>
              {fieldTitle}
              {required && <span className="text-status-error-text ml-1">*</span>}
            </Label>
            {fieldDescription && <p className="text-xs text-muted-foreground">{fieldDescription}</p>}
            <Input
              type={fieldSchema.format === 'email' ? 'email' : fieldSchema.format === 'date' ? 'date' : 'text'}
              id={fieldName}
              value={fieldValue(fieldName)}
              onChange={(e) => onFieldChange(fieldName, e.target.value)}
              required={required}
              className="h-11 text-base"
            />
          </div>
        )

      case 'number':
      case 'integer':
        return (
          <div key={fieldName} className="space-y-2">
            <Label htmlFor={fieldName}>
              {fieldTitle}
              {required && <span className="text-status-error-text ml-1">*</span>}
            </Label>
            {fieldDescription && <p className="text-xs text-muted-foreground">{fieldDescription}</p>}
            <Input
              type="number"
              id={fieldName}
              value={fieldValue(fieldName)}
              onChange={(e) => onFieldChange(fieldName, e.target.value ? Number(e.target.value) : '')}
              required={required}
              step={fieldType === 'integer' ? 1 : 'any'}
              className="h-11 text-base"
            />
          </div>
        )

      case 'boolean':
        return (
          <div key={fieldName} className="space-y-2">
            <div className="flex items-center gap-3 h-11">
              <Checkbox
                id={fieldName}
                checked={!!formData[fieldName]}
                onCheckedChange={(checked) => onFieldChange(fieldName, !!checked)}
              />
              <Label htmlFor={fieldName} className="font-medium">
                {fieldTitle}
                {required && <span className="text-status-error-text ml-1">*</span>}
              </Label>
            </div>
            {fieldDescription && <p className="text-xs text-muted-foreground">{fieldDescription}</p>}
          </div>
        )

      default:
        return (
          <div key={fieldName} className="space-y-2">
            <Label htmlFor={fieldName}>
              {fieldTitle}
              {required && <span className="text-status-error-text ml-1">*</span>}
            </Label>
            {fieldDescription && <p className="text-xs text-muted-foreground">{fieldDescription}</p>}
            <Input
              type="text"
              id={fieldName}
              value={fieldValue(fieldName)}
              onChange={(e) => onFieldChange(fieldName, e.target.value)}
              required={required}
              className="h-11 text-base"
            />
          </div>
        )
    }
  }

  return (
    <div className="space-y-4 pb-4">
      <div className="flex items-start justify-between gap-2">
        <h1 className="text-lg font-semibold">{task.taskName}</h1>
        <span className={`shrink-0 inline-flex items-center px-2 py-1 rounded text-xs font-medium ${getStatusBadgeClass(task.status)}`}>
          {t(`workflows.tasks.statuses.${task.status}`)}
        </span>
      </div>

      {task.description && (
        <p className="text-sm text-muted-foreground">{task.description}</p>
      )}

      {isOverdue && (
        <div className="bg-status-error-bg border border-status-error-border rounded-lg p-3">
          <p className="text-sm text-status-error-text font-medium">{t('workflows.tasks.detail.overdueWarning')}</p>
        </div>
      )}

      <div className="rounded-lg bg-muted/50 p-3 space-y-2.5">
        <h2 className="text-xs font-semibold uppercase text-muted-foreground">{t('workflows.tasks.detail.sections.taskInfo')}</h2>
        <div className="space-y-2 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">{t('workflows.tasks.fields.createdAt')}:</span>
            <span className="text-right text-xs">{formatDisplayDateTime(task.createdAt, locale)}</span>
          </div>
          {task.dueDate && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">{t('workflows.tasks.fields.dueDate')}:</span>
              <span className={`text-right text-xs ${isOverdue ? 'text-status-error-text font-medium' : ''}`}>
                {formatDisplayDateTime(task.dueDate, locale)}
              </span>
            </div>
          )}
          {task.assignedTo && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">{t('workflows.tasks.detail.assignedTo')}:</span>
              <span className="text-right">{task.assignedTo}</span>
            </div>
          )}
          <div className="flex justify-between">
            <span className="text-muted-foreground">{t('workflows.tasks.detail.workflowInstance')}:</span>
            <Link
              href={`/backend/instances/${task.workflowInstanceId}`}
              className="text-primary hover:underline text-xs font-mono"
            >
              {task.workflowInstanceId.slice(0, 8)}...
            </Link>
          </div>
        </div>
      </div>

      {showCannotComplete && (
        <div data-testid="mobile-task-cannot-complete" className="bg-status-info-bg border border-status-info-border rounded-lg p-3">
          <p className="text-sm text-status-info-text">{t('workflows.tasks.detail.cannotComplete')}</p>
        </div>
      )}

      {showForm && (
        <form onSubmit={onSubmit} data-testid="mobile-task-form" className="space-y-4">
          {task.formSchema?.properties && (
            <>
              <Separator />
              <h2 className="text-base font-semibold">{t('workflows.tasks.detail.sections.form')}</h2>
              <div className="space-y-4">
                {Object.keys(task.formSchema!.properties!).map((fieldName) =>
                  renderFormField(fieldName, task.formSchema!.properties![fieldName])
                )}
              </div>
            </>
          )}

          {!task.formSchema?.properties && (
            <div className="bg-status-info-bg border border-status-info-border rounded-lg p-3">
              <p className="text-sm text-status-info-text">{t('workflows.tasks.detail.noFormSchema')}</p>
            </div>
          )}

          <Separator />

          <div className="space-y-2">
            <Label htmlFor="m-comments">
              {t('workflows.tasks.detail.comments')} ({t('workflows.tasks.detail.optional')})
            </Label>
            <Textarea
              id="m-comments"
              value={comments}
              onChange={(e) => onCommentsChange(e.target.value)}
              rows={3}
              className="text-base"
              placeholder={t('workflows.tasks.detail.commentsPlaceholder')}
            />
          </div>

          <div className="sticky bottom-0 border-t bg-background p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] z-10">
            {decisions && decisions.length > 0 ? (
              <div className="flex flex-col gap-2" data-testid="mobile-task-decisions">
                {decisions.map((decision) => (
                  <Button
                    key={decision.id}
                    type="button"
                    variant={decision.style === 'destructive' ? 'destructive' : decision.style === 'secondary' ? 'outline' : 'default'}
                    disabled={submitting}
                    onClick={() => onDecision?.(decision.id)}
                    className="h-11"
                  >
                    {flattenTaskText(decision.label) ?? decision.id}
                  </Button>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  onClick={onCancel}
                  disabled={submitting}
                  className="h-11"
                >
                  {t('common.cancel')}
                </Button>
              </div>
            ) : (
              <div className="flex gap-3">
                <Button
                  type="submit"
                  disabled={submitting}
                  className="flex-1 h-11"
                >
                  {submitting ? t('workflows.tasks.detail.submitting') : t('workflows.tasks.detail.completeTask')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={onCancel}
                  disabled={submitting}
                  className="h-11"
                >
                  {t('common.cancel')}
                </Button>
              </div>
            )}
          </div>
        </form>
      )}

      {task.status === 'COMPLETED' && task.formData && (
        <>
          <Separator />
          <JsonDisplay
            data={task.formData}
            title={t('workflows.tasks.detail.sections.submittedData')}
            maxInitialDepth={2}
          />
          {task.comments && (
            <div className="bg-muted/50 rounded-lg p-3">
              <p className="text-sm font-medium text-foreground mb-1">{t('workflows.tasks.detail.comments')}:</p>
              <p className="text-sm text-muted-foreground whitespace-pre-wrap">{task.comments}</p>
            </div>
          )}
        </>
      )}
    </div>
  )
}
