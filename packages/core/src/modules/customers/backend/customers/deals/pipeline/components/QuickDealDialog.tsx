"use client"

import * as React from 'react'
import { DEFAULT_DEAL_STATUS_VOCABULARY, canonicalDealStatus, type DealStatusVocabulary } from '../../../../../lib/dealStatus'
import { z } from 'zod'
import { E } from '#generated/entities.ids.generated'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Avatar } from '@open-mercato/ui/primitives/avatar'
import { CrudForm, type CrudField, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { ComboboxInput } from '@open-mercato/ui/backend/inputs/ComboboxInput'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { localizeKanbanPermissionError } from '../requestError'
import { extensionPoints } from '../../../../../extension-points'
import { DealTypeField } from '@open-mercato/core/modules/customers/components/detail/DealTypeField'
import {
  dealProbabilityFieldSchema,
  parseDealProbability,
} from '@open-mercato/core/modules/customers/components/detail/create/dealNumericInput'
import { normalizeDealTypeToken } from '@open-mercato/core/modules/customers/lib/dealTypeConstants'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { translateWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { registerComponent } from '@open-mercato/shared/modules/widgets/component-registry'

// Deal status values written by the kanban flow. These intentionally do NOT include 'closed'
// because the rest of the app only persists 'lost' for lost deals (see StatusFilterPopover
// notes). 'in_progress' is kept for backwards compatibility with quick-deals created from
// the previous version of this dialog. Deals written before 0.7.1 carry the misspelled
// 'loose'; readers still match it through `lib/dealStatus.ts`, but no writer produces it.
const STATUS_OPTIONS = ['open', 'in_progress', 'win', 'lost'] as const

/**
 * Tenant currency option. The page resolves these from the currencies module (see
 * `useCurrencyDictionary`) and passes them in; we no longer hardcode the 4-currency
 * list that previously locked tenants on CZK/SEK/HUF/etc. out of quick-add.
 */
export type QuickDealCurrencyOption = {
  code: string
  label?: string
  isBase?: boolean
}

const FALLBACK_CURRENCIES: QuickDealCurrencyOption[] = [
  { code: 'USD', isBase: true },
  { code: 'EUR' },
  { code: 'GBP' },
  { code: 'PLN' },
]

export type QuickDealContext = {
  pipelineId: string
  pipelineName: string
  pipelineStageId: string
  pipelineStageLabel: string
}

export type QuickDealCompanyOption = {
  id: string
  label: string
}

/**
 * Registered component id for the kanban quick-add dialog. Downstream apps can
 * target it from `widgets/components.ts` to replace/wrap the dialog or to
 * transform its props — e.g. `defaultProbability: null` so quick-create stops
 * seeding a probability that overrides pipeline automation (#4329).
 */
export const QUICK_DEAL_DIALOG_COMPONENT_ID = 'dialog:customers.deals.quickDeal'

/** Probability seeded into the quick-add form when the host passes no override. */
export const DEFAULT_QUICK_DEAL_PROBABILITY = 25

export type QuickDealDialogProps = {
  vocabulary?: DealStatusVocabulary
  open: boolean
  context: QuickDealContext | null
  onClose: () => void
  onCreated: () => void
  currentUserId?: string
  currentUserLabel?: string
  /** Companies offered before the user types (the page passes the first ones by name). */
  companies?: QuickDealCompanyOption[]
  /**
   * Finds companies by the typed text, so a company outside `companies` can be picked too.
   * Pass a stable reference: a new function restarts the search. Without it the field
   * offers `companies` only.
   */
  searchCompanies?: (query: string) => Promise<QuickDealCompanyOption[]>
  /**
   * Probability pre-filled in the collapsed "More details" group. `null` leaves
   * the field empty, so quick-create sends no `probability` at all and whatever
   * the pipeline/automation derives for the target stage stands. Defaults to
   * `DEFAULT_QUICK_DEAL_PROBABILITY` to preserve the historic behavior.
   */
  defaultProbability?: number | null
  /**
   * Tenant currency list. When omitted (e.g. dictionary not yet loaded), we render a
   * conservative fallback so the dialog still works end-to-end. The default selection is
   * always the entry with `isBase: true`, falling back to the first item.
   */
  currencies?: QuickDealCurrencyOption[]
}

type QuickDealFormValues = {
  title: string
  valueAmount: number | null
  valueCurrency: string
  companyId: string
  status: string
  dealType?: string | null
  probability: number | string | null
  expectedCloseAt: string
  description: string
}

const QUICK_DEAL_CONTEXT_ID = 'customers-deals-kanban:quick-deal'

export function QuickDealDialog({
  vocabulary = DEFAULT_DEAL_STATUS_VOCABULARY,
  open,
  context,
  onClose,
  onCreated,
  currentUserId,
  currentUserLabel,
  companies = [],
  searchCompanies,
  currencies,
  defaultProbability = DEFAULT_QUICK_DEAL_PROBABILITY,
}: QuickDealDialogProps): React.ReactElement | null {
  const t = useT()
  // Re-mount CrudForm whenever the dialog opens so cleared state is consistently fresh.
  // We also key on `context?.pipelineStageId` so reopening from a different stage doesn't
  // reuse stale field values (the page passes a fresh stage in `context` each time).
  const [formInstanceKey, setFormInstanceKey] = React.useState(0)
  React.useEffect(() => {
    if (open) setFormInstanceKey((current) => current + 1)
  }, [open])


  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: QUICK_DEAL_CONTEXT_ID, blockedMessage: translateWithFallback(t, 'ui.forms.flash.saveBlocked', 'Save blocked by validation') })

  const titleRequiredMessage = translateWithFallback(
    t,
    'customers.deals.kanban.quickDeal.title.required',
    'Title is required.',
  )

  // Default currency selection: tenant base currency, else first available, else 'USD' as
  // a last-resort literal that satisfies the form validator (which now accepts any 3-char
  // code rather than a hardcoded enum).
  const resolvedCurrencies = React.useMemo(
    () => (currencies && currencies.length > 0 ? currencies : FALLBACK_CURRENCIES),
    [currencies],
  )
  const defaultCurrencyCode = React.useMemo(() => {
    const base = resolvedCurrencies.find((currency) => currency.isBase)
    return base?.code ?? resolvedCurrencies[0]?.code ?? 'USD'
  }, [resolvedCurrencies])

  const formSchema = React.useMemo(
    () =>
      z.object({
        title: z.string().trim().min(1, titleRequiredMessage),
        valueAmount: z.number().min(0).nullable().optional(),
        // The set of valid currencies is tenant-defined and resolved at runtime; we accept
        // any non-empty string here and let the server (which knows the canonical list)
        // reject anything bogus.
        valueCurrency: z.string().min(1),
        companyId: z.string().optional(),
        status: z.string().refine((value) => STATUS_OPTIONS.some((status) => canonicalDealStatus(status, vocabulary) === value)),
        dealType: z.string().trim().refine((value) => normalizeDealTypeToken(value).ok, 'customers.deals.form.dealType.invalid').nullish(),
        probability: dealProbabilityFieldSchema,
        expectedCloseAt: z.string().optional(),
        description: z.string().optional(),
      }),
      // Cast widens to QuickDealFormValues so CrudForm's TValues generic stays exact.
    [titleRequiredMessage, vocabulary],
  ) as unknown as z.ZodType<QuickDealFormValues>

  const initialValues = React.useMemo<Partial<QuickDealFormValues>>(
    () => ({
      title: '',
      valueAmount: null,
      valueCurrency: defaultCurrencyCode,
      companyId: '',
      status: 'open',
      dealType: '',
      probability: defaultProbability,
      expectedCloseAt: '',
      description: '',
    }),
    [defaultCurrencyCode, defaultProbability],
  )

  const loadCompanySuggestions = React.useMemo(() => {
    if (!searchCompanies) return undefined
    return async (query?: string) => {
      const search = query?.trim() ?? ''
      // `companies` already covers the field before anything is typed.
      if (!search) return []
      const matches = await searchCompanies(search)
      return matches.map((company) => ({ value: company.id, label: company.label }))
    }
  }, [searchCompanies])

  const fields = React.useMemo<CrudField[]>(
    () => {
      const list: CrudField[] = [
        {
          // CrudForm auto-focuses the first field of the first group on mount; we don't
          // need (and CrudField doesn't accept) an explicit `autoFocus` prop here.
          id: 'title',
          label: translateWithFallback(t, 'customers.deals.kanban.quickDeal.title.label', 'Deal title'),
          type: 'text',
          required: true,
          placeholder: translateWithFallback(
            t,
            'customers.deals.kanban.quickDeal.title.placeholder',
            'e.g. Q3 Expansion — Lighting Package',
          ),
        },
        {
          id: 'valueAmount',
          label: translateWithFallback(t, 'customers.deals.kanban.quickDeal.value', 'Value'),
          type: 'number',
          layout: 'half',
          placeholder: '0',
        },
        {
          id: 'valueCurrency',
          label: translateWithFallback(t, 'customers.deals.kanban.quickDeal.currency', 'Currency'),
          type: 'select',
          layout: 'half',
          options: resolvedCurrencies.map((currency) => ({
            value: currency.code,
            label: currency.label && currency.label !== currency.code
              ? `${currency.code} — ${currency.label}`
              : currency.code,
          })),
        },
        {
          // Company is a typeahead (ComboboxInput) rather than a plain <select>: tenants
          // with hundreds of companies get an unusable dropdown otherwise. The `seedOptions`
          // carry the first companies the page already loaded; typing searches all of them.
          id: 'companyId',
          label: translateWithFallback(t, 'customers.deals.kanban.quickDeal.company', 'Company'),
          type: 'custom',
          component: ({ value, setValue }) => (
            <ComboboxInput
              value={typeof value === 'string' ? value : ''}
              onChange={(next) => setValue(next)}
              seedOptions={companies.map((company) => ({ value: company.id, label: company.label }))}
              loadSuggestions={loadCompanySuggestions}
              placeholder={translateWithFallback(
                t,
                'customers.deals.kanban.quickDeal.companyPh',
                'Pick a company or add new…',
              )}
              allowCustomValues={false}
            />
          ),
        },
      ]
      // Owner is read-only display of the current user (mirrors original UX). Hidden when
      // we don't know the user — avoids confusing empty avatar cell.
      if (currentUserLabel) {
        list.push({
          id: 'owner',
          label: translateWithFallback(t, 'customers.deals.kanban.quickDeal.owner', 'Owner'),
          type: 'custom',
          readOnly: true,
          component: () => (
            <div className="flex h-9 items-center gap-2 rounded-md border border-input bg-card px-3 text-sm">
              <Avatar label={currentUserLabel} size="sm" />
              <span>{currentUserLabel}</span>
            </div>
          ),
        })
      }
      // Progressive disclosure: status + probability + close date + description live in
      // a separate "More details" group with `defaultExpanded: false` (configured via
      // collapsibleGroups on the host CrudForm).
      list.push(
        {
          id: 'status',
          label: translateWithFallback(t, 'customers.deals.kanban.quickDeal.status', 'Status'),
          type: 'select',
          options: STATUS_OPTIONS.map((statusValue) => ({
            value: canonicalDealStatus(statusValue, vocabulary),
            label: translateWithFallback(
              t,
              `customers.deals.kanban.quickDeal.status.${statusValue}`,
              statusValue,
            ),
          })),
        },
        {
          id: 'dealType',
          label: t('customers.deals.fields.dealType'),
          type: 'custom',
          component: ({ value, labelId, setValue, disabled }) => (
            <DealTypeField
              ariaLabelledBy={labelId}
              mode="create"
              value={typeof value === 'string' ? value : null}
              onChange={setValue}
              disabled={disabled}
            />
          ),
        },
        {
          id: 'probability',
          label: translateWithFallback(t, 'customers.deals.kanban.quickDeal.probability', 'Probability'),
          type: 'text',
          layout: 'half',
          placeholder: '25',
        },
        {
          id: 'expectedCloseAt',
          label: translateWithFallback(t, 'customers.deals.kanban.quickDeal.expectedClose', 'Expected close'),
          type: 'date',
          layout: 'half',
        },
        {
          id: 'description',
          label: translateWithFallback(t, 'customers.deals.kanban.quickDeal.description', 'Description'),
          type: 'textarea',
          rows: 3,
          placeholder: translateWithFallback(
            t,
            'customers.deals.kanban.quickDeal.description.placeholder',
            'Short context, decision makers or next steps. Markdown supported.',
          ),
        },
      )
      return list
    },
    [companies, currentUserLabel, loadCompanySuggestions, resolvedCurrencies, t, vocabulary],
  )

  const groups = React.useMemo<CrudFormGroup[]>(
    () => [
      {
        id: 'basic',
        // No title — keep the basic section flush with the dialog header.
        fields: ['title', 'valueAmount', 'valueCurrency', 'companyId', ...(currentUserLabel ? ['owner'] : [])],
      },
      {
        id: 'more',
        title: t('customers.deals.kanban.quickDeal.more'),
        fields: ['status', 'dealType', 'probability', 'expectedCloseAt', 'description'],
      },
    ],
    [currentUserLabel, t],
  )

  const handleSubmit = React.useCallback(
    async (values: QuickDealFormValues) => {
      if (!context) return
      const trimmedTitle = values.title.trim()
      if (!trimmedTitle.length) {
        throw createCrudFormError(titleRequiredMessage, { title: titleRequiredMessage })
      }
      const payload: Record<string, unknown> = {
        title: trimmedTitle,
        pipelineId: context.pipelineId,
        pipelineStageId: context.pipelineStageId,
        valueCurrency: values.valueCurrency,
      }
      if (typeof values.valueAmount === 'number' && Number.isFinite(values.valueAmount)) {
        payload.valueAmount = values.valueAmount
      }
      if (currentUserId) payload.ownerUserId = currentUserId
      if (values.companyId) payload.companyIds = [values.companyId]
      if (values.status) payload.status = canonicalDealStatus(values.status, vocabulary)
      if (values.dealType) payload.dealType = values.dealType
      const parsedProbability = parseDealProbability(values.probability)
      if (typeof parsedProbability === 'number') {
        payload.probability = parsedProbability
      }
      if (values.expectedCloseAt && values.expectedCloseAt.trim().length) {
        payload.expectedCloseAt = values.expectedCloseAt
      }
      if (values.description && values.description.trim().length) {
        payload.description = values.description
      }
      const { result } = await runMutation({
        operation: () => createCrud<{ id?: string; entityId?: string }>('customers/deals', payload, {
          errorMessage: translateWithFallback(t, 'customers.deals.create.error', 'Failed to create deal.'),
        }),
        context: { formId: QUICK_DEAL_CONTEXT_ID, resourceKind: 'customers.deal', retryLastMutation },
        mutationPayload: payload,
      }).catch((error: unknown) => {
        throw localizeKanbanPermissionError(error, t)
      })
      flash(
        translateWithFallback(t, 'customers.deals.kanban.quickDeal.success', 'Deal added to {stage}.', { stage: context.pipelineStageLabel }),
        'success',
      )
      return { resourceId: result?.id ?? result?.entityId }
    },
    [context, currentUserId, t, titleRequiredMessage, runMutation, retryLastMutation, vocabulary],
  )

  const handleSubmitSuccess = React.useCallback(() => {
    if (!context) return
    onCreated()
    onClose()
  }, [context, onCreated, onClose])

  if (!context) return null

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {translateWithFallback(t, 'customers.deals.kanban.quickDeal.title', 'Quick deal')}
          </DialogTitle>
          <DialogDescription>
            {translateWithFallback(
              t,
              'customers.deals.kanban.quickDeal.context',
              'Pipeline: {pipeline}, Stage: {stage}',
              { pipeline: context.pipelineName, stage: context.pipelineStageLabel },
            )}
          </DialogDescription>
        </DialogHeader>

        <CrudForm<QuickDealFormValues>
          key={`${context.pipelineStageId}:${formInstanceKey}`}
          embedded
          formId={QUICK_DEAL_CONTEXT_ID}
          entityId="customers.deal"
          entityIds={[E.customers.customer_deal]}
          resourceKind="customers.deal"
          injectionSpotId={extensionPoints.hosts.dealForm.spotId}
          injectionGroupAliases={{ details: 'basic' }}
          fields={fields}
          groups={groups}
          // The "More details" group starts collapsed; users can expand to set
          // status / probability / close date / description. Mirrors the previous
          // "+ More details" toggle.
          collapsibleGroups={{ pageType: 'customers.deals.kanban.quickDeal' }}
          initialValues={initialValues}
          schema={formSchema}
          submitLabel={translateWithFallback(t, 'customers.deals.kanban.quickDeal.submit', 'Add deal')}
          onSubmit={handleSubmit}
          onSubmitSuccess={handleSubmitSuccess}
        />
      </DialogContent>
    </Dialog>
  )
}

// Register so downstream apps can reach the dialog from `widgets/components.ts`
// (replace / wrap / propsTransform) instead of forking the whole kanban page
// just to change a default (#4329).
registerComponent<QuickDealDialogProps>({
  id: QUICK_DEAL_DIALOG_COMPONENT_ID,
  component: QuickDealDialog,
  metadata: {
    module: 'customers',
    description: 'Kanban quick-add deal dialog (pipeline board "+ deal").',
  },
})

export default QuickDealDialog
