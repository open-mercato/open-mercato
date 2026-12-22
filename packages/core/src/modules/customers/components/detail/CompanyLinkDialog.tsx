"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Label } from '@open-mercato/ui/primitives/label'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { RadioGroup } from '@open-mercato/ui/primitives/radio'
import { RadioField } from '@open-mercato/ui/primitives/radio-field'
import { ParentCompanySelectField } from './ParentCompanySelectField'
import type { CompanyLinkRow, CompanyLinkTypeOption } from './companyLinkTypes'

export type RelatedCompanyRole = 'parent' | 'child'

export type CompanyLinkCompanyRef = { id: string; displayName: string }

export type CompanyLinkSubmitInput = {
  type: CompanyLinkTypeOption
  relatedRole: RelatedCompanyRole
  relatedCompany: CompanyLinkCompanyRef
}

export type CompanyLinkSubmitResult = { ok: true } | { ok: false; message?: string; directionOutdated?: boolean }

type CompanyLinkFormValue = {
  linkTypeId: string | null
  relatedRole: RelatedCompanyRole | null
  relatedCompany: CompanyLinkCompanyRef | null
}

type Translate = ReturnType<typeof useT>

const EMPTY_FORM: CompanyLinkFormValue = { linkTypeId: null, relatedRole: null, relatedCompany: null }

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

export function describeCompanyLink(
  t: Translate,
  input: { companyName: string; relatedName: string; type: CompanyLinkTypeOption; relatedRole: RelatedCompanyRole | null },
): string | null {
  const { companyName, relatedName, type, relatedRole } = input
  if (type.dependencyType !== 'parent_child') {
    return t('customers.companyLinks.form.summaryEqual', '{{company}} and {{related}} are related as {{label}}.', {
      company: companyName,
      related: relatedName,
      label: type.name,
    })
  }
  if (!relatedRole) return null
  const label =
    relatedRole === 'parent'
      ? type.childLabel ?? t('customers.companyLinks.form.child', 'Child')
      : type.parentLabel ?? t('customers.companyLinks.form.parent', 'Parent')
  return t('customers.companyLinks.form.summaryDirected', '{{company}} is the {{label}} of {{related}}.', {
    company: companyName,
    related: relatedName,
    label,
  })
}

export type CompanyLinkDialogProps = {
  open: boolean
  companyId: string
  companyName: string
  organizationId: string | null
  link: CompanyLinkRow | null
  types: CompanyLinkTypeOption[]
  onOpenChange: (open: boolean) => void
  onSubmit: (input: CompanyLinkSubmitInput, link: CompanyLinkRow | null) => Promise<CompanyLinkSubmitResult>
}

export function CompanyLinkDialog({
  open,
  companyId,
  companyName,
  organizationId,
  link,
  types,
  onOpenChange,
  onSubmit,
}: CompanyLinkDialogProps) {
  const t = useT()
  const directionLabelId = React.useId()
  const [value, setValue] = React.useState<CompanyLinkFormValue>(EMPTY_FORM)
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const typesRef = React.useRef(types)
  typesRef.current = types

  React.useEffect(() => {
    if (!open) return
    setError(null)
    if (link) {
      setValue({
        linkTypeId: link.linkType.id,
        relatedRole: link.role === 'peer' ? null : link.role,
        relatedCompany: { id: link.relatedCompany.id, displayName: link.relatedCompany.displayName },
      })
      return
    }
    const available = typesRef.current
    setValue({ ...EMPTY_FORM, linkTypeId: available.length === 1 ? available[0].id : null })
  }, [link, open])

  const update = React.useCallback((patch: Partial<CompanyLinkFormValue>) => {
    setError(null)
    setValue((current) => ({ ...current, ...patch }))
  }, [])

  const selectedType = types.find((type) => type.id === value.linkTypeId) ?? null
  const shownTypeRef = React.useRef<CompanyLinkTypeOption | null>(null)
  React.useEffect(() => {
    const shownType = shownTypeRef.current
    shownTypeRef.current = open ? selectedType : null
    if (!open || !shownType || !selectedType || shownType.id !== selectedType.id) return
    const directionMeaningChanged =
      shownType.dependencyType !== selectedType.dependencyType ||
      shownType.parentLabel !== selectedType.parentLabel ||
      shownType.childLabel !== selectedType.childLabel
    if (directionMeaningChanged) setValue((current) => ({ ...current, relatedRole: null }))
  }, [open, selectedType])

  const isDirected = selectedType?.dependencyType === 'parent_child'
  const canSubmit = Boolean(selectedType && value.relatedCompany && (!isDirected || value.relatedRole))
  const companyRole = value.relatedRole === 'parent' ? 'child' : value.relatedRole === 'child' ? 'parent' : ''
  const directionLabel = t('customers.companyLinks.form.companyIs', '{{name}} is the', { name: companyName })
  const companyLabel = t('customers.companyLinks.form.company', 'Company')
  const summary =
    selectedType && value.relatedCompany
      ? describeCompanyLink(t, {
          companyName,
          relatedName: value.relatedCompany.displayName,
          type: selectedType,
          relatedRole: value.relatedRole,
        })
      : null

  const handleSubmit = React.useCallback(async () => {
    if (!selectedType || !value.relatedCompany || !canSubmit || submitting) return
    if (link && link.linkType.id === selectedType.id && (!isDirected || link.role === value.relatedRole)) {
      onOpenChange(false)
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const result = await onSubmit(
        { type: selectedType, relatedRole: value.relatedRole ?? 'child', relatedCompany: value.relatedCompany },
        link,
      )
      if (result.ok) onOpenChange(false)
      else {
        if (result.directionOutdated) setValue((current) => ({ ...current, relatedRole: null }))
        if (result.message) setError(result.message)
      }
    } finally {
      setSubmitting(false)
    }
  }, [canSubmit, isDirected, link, onOpenChange, onSubmit, selectedType, submitting, value.relatedCompany, value.relatedRole])

  const handleKeyDown = (event: React.KeyboardEvent) => {
    // Portaled pickers bubble here through React; Enter there chooses an option, it does not submit.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleSubmit()
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (next || !submitting) onOpenChange(next) }}>
      <DialogContent onKeyDown={handleKeyDown} data-testid="company-link-dialog" data-mode={link ? 'edit' : 'add'}>
        <DialogHeader>
          <DialogTitle>
            {link
              ? t('customers.companyLinks.dialog.editTitle', 'Edit relationship')
              : t('customers.companyLinks.dialog.addTitle', 'Add relationship')}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label htmlFor="company-link-type">{t('customers.companyLinks.form.type', 'Relationship type')}</Label>
            <Select
              value={value.linkTypeId ?? ''}
              onValueChange={(next) => update(link ? { linkTypeId: next } : { linkTypeId: next, relatedRole: null })}
              disabled={submitting}
            >
              <SelectTrigger id="company-link-type" data-testid="company-link-type">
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
          {selectedType && isDirected ? (
            <div className="space-y-2">
              <Label id={directionLabelId}>{directionLabel}</Label>
              <RadioGroup
                value={companyRole}
                aria-labelledby={directionLabelId}
                disabled={submitting}
                onValueChange={(next) => update({ relatedRole: next === 'parent' ? 'child' : 'parent' })}
              >
                <RadioField
                  value="parent"
                  data-testid="company-link-company-is-parent"
                  contentClassName="break-words"
                  label={selectedType.parentLabel ?? t('customers.companyLinks.form.parent', 'Parent')}
                />
                <RadioField
                  value="child"
                  data-testid="company-link-company-is-child"
                  contentClassName="break-words"
                  label={selectedType.childLabel ?? t('customers.companyLinks.form.child', 'Child')}
                />
              </RadioGroup>
            </div>
          ) : null}
          <div className="space-y-2">
            <Label>{companyLabel}</Label>
            {link ? (
              <p className="break-words text-sm text-foreground" data-testid="company-link-related-company">
                {link.relatedCompany.displayName}
              </p>
            ) : (
              <ParentCompanySelectField
                companyId={companyId}
                organizationId={organizationId}
                value={value.relatedCompany?.id ?? null}
                displayName={value.relatedCompany?.displayName ?? ''}
                onChange={(id, displayName) => update({ relatedCompany: id ? { id, displayName } : null })}
                disabled={submitting}
                labels={{
                  label: companyLabel,
                  placeholder: t('customers.companyLinks.form.companyPlaceholder', 'Search for a company'),
                  loadError: t('customers.companyLinks.form.companyLoadError', 'Could not load companies.'),
                  clear: t('customers.companyLinks.form.companyClear', 'Clear company'),
                  selectOrganization: t('customers.companyLinks.form.companySelectOrganization', 'Select an organization to choose a company'),
                }}
              />
            )}
          </div>
          {summary ? (
            <p className="break-words rounded-md border bg-muted/30 p-3 text-sm text-foreground" data-testid="company-link-summary">
              {summary}
            </p>
          ) : null}
          {error ? (
            <Alert status="error" data-testid="company-link-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            {t('customers.companyLinks.dialog.cancel', 'Cancel')}
          </Button>
          <Button onClick={() => void handleSubmit()} disabled={submitting || !canSubmit} data-testid="company-link-submit">
            {submitting ? <Spinner className="mr-2 h-4 w-4" /> : null}
            {link ? t('customers.companyLinks.dialog.save', 'Save') : t('customers.companyLinks.dialog.addConfirm', 'Add relationship')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default CompanyLinkDialog
