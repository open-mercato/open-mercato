"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Label } from '@open-mercato/ui/primitives/label'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import type { CompanyLinkRow, CompanyLinkTypeOption } from './companyLinkTypes'

export type RelatedCompanyRole = 'parent' | 'child'

export type CompanyLinkSettingsValue = {
  linkTypeId: string | null
  relatedRole: RelatedCompanyRole
}

export function buildCompanyLinkEndpoints(
  companyId: string,
  relatedCompanyId: string,
  type: CompanyLinkTypeOption,
  relatedRole: RelatedCompanyRole,
): { sourceCompanyId: string; targetCompanyId: string } {
  if (type.dependencyType === 'parent_child' && relatedRole === 'parent') {
    return { sourceCompanyId: relatedCompanyId, targetCompanyId: companyId }
  }
  return { sourceCompanyId: companyId, targetCompanyId: relatedCompanyId }
}

type CompanyLinkSettingsFieldsProps = {
  types: CompanyLinkTypeOption[]
  value: CompanyLinkSettingsValue
  onChange: (next: CompanyLinkSettingsValue) => void
  directionLabel: string
  idPrefix: string
}

export function CompanyLinkSettingsFields({ types, value, onChange, directionLabel, idPrefix }: CompanyLinkSettingsFieldsProps) {
  const t = useT()
  const selectedType = types.find((type) => type.id === value.linkTypeId) ?? null
  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-type`}>{t('customers.companyLinks.form.type', 'Relationship type')}</Label>
        <Select
          value={value.linkTypeId ?? undefined}
          onValueChange={(next) => onChange({ ...value, linkTypeId: next })}
        >
          <SelectTrigger id={`${idPrefix}-type`} data-testid={`${idPrefix}-type`}>
            <SelectValue placeholder={t('customers.companyLinks.form.typePlaceholder', 'Choose a relationship type')} />
          </SelectTrigger>
          <SelectContent>
            {types.map((type) => (
              <SelectItem key={type.id} value={type.id}>
                {type.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {selectedType?.dependencyType === 'parent_child' ? (
        <div className="space-y-2">
          <Label>{directionLabel}</Label>
          <SegmentedControl
            value={value.relatedRole}
            aria-label={directionLabel}
            onValueChange={(next) => onChange({ ...value, relatedRole: next === 'child' ? 'child' : 'parent' })}
          >
            <SegmentedControlItem value="parent" data-testid={`${idPrefix}-role-parent`}>
              {selectedType.parentLabel ?? t('customers.companyLinks.form.parent', 'Parent')}
            </SegmentedControlItem>
            <SegmentedControlItem value="child" data-testid={`${idPrefix}-role-child`}>
              {selectedType.childLabel ?? t('customers.companyLinks.form.child', 'Child')}
            </SegmentedControlItem>
          </SegmentedControl>
        </div>
      ) : null}
    </div>
  )
}

export type CompanyLinkDialogProps = {
  open: boolean
  link: CompanyLinkRow | null
  types: CompanyLinkTypeOption[]
  onOpenChange: (open: boolean) => void
  onSubmit: (link: CompanyLinkRow, value: CompanyLinkSettingsValue) => Promise<void>
}

export function CompanyLinkDialog({ open, link, types, onOpenChange, onSubmit }: CompanyLinkDialogProps) {
  const t = useT()
  const [value, setValue] = React.useState<CompanyLinkSettingsValue>({ linkTypeId: null, relatedRole: 'parent' })
  const [submitting, setSubmitting] = React.useState(false)

  React.useEffect(() => {
    if (!open || !link) return
    setValue({ linkTypeId: link.linkType.id, relatedRole: link.role === 'child' ? 'child' : 'parent' })
  }, [link, open])

  const canSubmit = Boolean(link && value.linkTypeId && types.some((type) => type.id === value.linkTypeId))

  const handleSubmit = React.useCallback(async () => {
    if (!link || !canSubmit || submitting) return
    setSubmitting(true)
    try {
      await onSubmit(link, value)
      onOpenChange(false)
    } catch {
      return
    } finally {
      setSubmitting(false)
    }
  }, [canSubmit, link, onOpenChange, onSubmit, submitting, value])

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleSubmit()
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onKeyDown={handleKeyDown} data-testid="company-link-edit-dialog">
        <DialogHeader>
          <DialogTitle>{t('customers.companyLinks.dialog.editTitle', 'Edit relationship')}</DialogTitle>
        </DialogHeader>
        {link ? (
          <div className="space-y-4 py-2">
            <p className="text-sm text-muted-foreground">{link.relatedCompany.displayName}</p>
            <CompanyLinkSettingsFields
              types={types}
              value={value}
              onChange={setValue}
              idPrefix="company-link-edit"
              directionLabel={t('customers.companyLinks.form.relatedIs', '{{name}} is the', { name: link.relatedCompany.displayName })}
            />
          </div>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            {t('customers.companyLinks.dialog.cancel', 'Cancel')}
          </Button>
          <Button onClick={() => void handleSubmit()} disabled={submitting || !canSubmit}>
            {submitting ? <Spinner className="mr-2 h-4 w-4" /> : null}
            {t('customers.companyLinks.dialog.save', 'Save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default CompanyLinkDialog
