import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Input } from '@open-mercato/ui/primitives/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { MAX_COMPANY_NAME_LENGTH, type CompanyDecision, type CompanyNoneReason, type ContactCandidate } from './types'
import { isDecisionValid } from './selection'

const CREATE_VALUE = 'create'
const NONE_VALUE = 'none'
const CHOOSE_VALUE = 'choose'
const LINK_PREFIX = 'link:'

const NONE_REASON_LABELS: Record<CompanyNoneReason, { key: string; fallback: string }> = {
  free_mail: { key: 'channel_ms365.contactsImport.company.noneReason.free_mail', fallback: 'Free-mail address, so no company is suggested.' },
  no_email: { key: 'channel_ms365.contactsImport.company.noneReason.no_email', fallback: 'No email address, so no company is suggested.' },
  invalid_domain: { key: 'channel_ms365.contactsImport.company.noneReason.invalid_domain', fallback: 'The email domain is not valid, so no company is suggested.' },
  own_domain: { key: 'channel_ms365.contactsImport.company.noneReason.own_domain', fallback: 'A colleague at your own domain, so no company is suggested.' },
}

export type CompanyDecisionCellProps = {
  contact: ContactCandidate
  decision: CompanyDecision
  canCreateCompanies: boolean
  disabled?: boolean
  error?: string | null
  onChange: (decision: CompanyDecision) => void
  onChooseOther: () => void
}

function decisionValue(decision: CompanyDecision): string {
  if (decision.action === 'link') return `${LINK_PREFIX}${decision.companyEntityId}`
  if (decision.action === 'create') return CREATE_VALUE
  return NONE_VALUE
}

export function CompanyDecisionCell({
  contact,
  decision,
  canCreateCompanies,
  disabled,
  error,
  onChange,
  onChooseOther,
}: CompanyDecisionCellProps) {
  const t = useT()
  const company = contact.company
  const contactLabel = contact.displayName ?? contact.emails[0] ?? contact.contactId
  const linkOptions = React.useMemo(() => {
    const options = company.type === 'existing' ? [...company.companies] : []
    if (decision.action === 'link' && !options.some((option) => option.entityId === decision.companyEntityId)) {
      options.push({ entityId: decision.companyEntityId, displayName: decision.displayName })
    }
    return options
  }, [company, decision])

  const handleValueChange = React.useCallback((value: string) => {
    if (value === CHOOSE_VALUE) {
      onChooseOther()
      return
    }
    if (value === NONE_VALUE) {
      onChange({ action: 'none' })
      return
    }
    if (value === CREATE_VALUE && company.type === 'new') {
      onChange({ action: 'create', name: company.suggestedName, domain: company.domain })
      return
    }
    if (value.startsWith(LINK_PREFIX)) {
      const companyEntityId = value.slice(LINK_PREFIX.length)
      const option = linkOptions.find((entry) => entry.entityId === companyEntityId)
      if (option) onChange({ action: 'link', companyEntityId, displayName: option.displayName })
    }
  }, [company, linkOptions, onChange, onChooseOther])

  const noneReason = company.type === 'none'
    ? t(NONE_REASON_LABELS[company.reason].key, NONE_REASON_LABELS[company.reason].fallback)
    : null
  const nameInvalid = decision.action === 'create' && !isDecisionValid(decision)

  return (
    <div className="flex min-w-56 max-w-xs flex-col gap-1.5">
      <Select value={decisionValue(decision)} onValueChange={handleValueChange} disabled={disabled}>
        <SelectTrigger
          size={32}
          aria-invalid={error ? true : undefined}
          aria-label={t('channel_ms365.contactsImport.company.selectAria', 'Company for {name}', { name: contactLabel })}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {linkOptions.map((option) => (
            <SelectItem key={option.entityId} value={`${LINK_PREFIX}${option.entityId}`}>
              {t('channel_ms365.contactsImport.company.link', 'Link to {name}', { name: option.displayName })}
            </SelectItem>
          ))}
          {company.type === 'new' ? (
            <SelectItem value={CREATE_VALUE} disabled={!canCreateCompanies}>
              {t('channel_ms365.contactsImport.company.create', 'Create company "{name}" ({domain})', {
                name: decision.action === 'create' ? decision.name : company.suggestedName,
                domain: decision.action === 'create' ? decision.domain : company.domain,
              })}
            </SelectItem>
          ) : null}
          <SelectItem value={CHOOSE_VALUE}>
            {t('channel_ms365.contactsImport.company.chooseOther', 'Choose another company…')}
          </SelectItem>
          <SelectItem value={NONE_VALUE}>
            {t('channel_ms365.contactsImport.company.none', 'No company')}
          </SelectItem>
        </SelectContent>
      </Select>
      {decision.action === 'create' ? (
        <Input
          value={decision.name}
          maxLength={MAX_COMPANY_NAME_LENGTH}
          disabled={disabled}
          aria-invalid={nameInvalid || undefined}
          aria-label={t('channel_ms365.contactsImport.company.createNameAria', 'Name of the new company for {name}', { name: contactLabel })}
          onChange={(event) => onChange({ action: 'create', name: event.target.value, domain: decision.domain })}
        />
      ) : null}
      {error ? (
        <span className="text-xs text-status-error-text" role="alert">{error}</span>
      ) : null}
      {company.type === 'new' && !canCreateCompanies ? (
        <span className="text-xs text-muted-foreground">
          {t('channel_ms365.contactsImport.company.createNotAllowed', 'You cannot create companies, so no company is created by default.')}
        </span>
      ) : null}
      {noneReason ? <span className="text-xs text-muted-foreground">{noneReason}</span> : null}
    </div>
  )
}
