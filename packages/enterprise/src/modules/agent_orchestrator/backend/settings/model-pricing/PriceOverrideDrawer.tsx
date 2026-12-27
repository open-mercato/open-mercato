"use client"

/**
 * Adds a tenant price VERSION for a model. optimistic-lock-exempt — overrides
 * are append-only (each save is a new row with its own effectiveFrom), so there
 * is no record version to guard.
 */

import * as React from 'react'
import { z } from 'zod'
import { CircleDollarSign } from 'lucide-react'
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@open-mercato/ui/primitives/drawer'
import { CrudForm, type CrudField, type CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { PriceMeter, PriceRule } from '../../../lib/pricing/types'

export type OverridePrefill = {
  provider: string
  model: string
  contextWindow?: number | null
  rules?: PriceRule[]
}

type Props = {
  open: boolean
  prefill: OverridePrefill | null
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}

const STANDARD_METERS = ['input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output', 'reasoning', 'request'] as const
type StandardMeter = (typeof STANDARD_METERS)[number]

type FormValues = {
  provider: string
  model: string
  effectiveFrom?: string
  contextWindow?: number | string | null
  notes?: string
  thresholdTokens?: number | string | null
  thresholdInput?: string
  thresholdOutput?: string
} & Partial<Record<`rate_${StandardMeter}`, string>>

const DECIMAL = /^\d{1,9}(\.\d{1,9})?$/

function readRate(values: FormValues, meter: StandardMeter): string | null {
  const raw = values[`rate_${meter}`]
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  return trimmed ? trimmed : null
}

function toPositiveInt(raw: unknown): number | null {
  const numeric = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim())
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null
}

function initialFromPrefill(prefill: OverridePrefill | null): FormValues {
  const values: FormValues = {
    provider: prefill?.provider ?? '',
    model: prefill?.model ?? '',
    contextWindow: prefill?.contextWindow ?? null,
  }
  for (const rule of prefill?.rules ?? []) {
    const isStandard = !rule.when || (!rule.when.minPromptTokens && (!rule.when.serviceTier || rule.when.serviceTier === 'standard') && !rule.when.region)
    if (isStandard && (STANDARD_METERS as readonly string[]).includes(rule.meter)) {
      values[`rate_${rule.meter as StandardMeter}`] = rule.usdPerMillion
    }
    const isThreshold = rule.when?.minPromptTokens && !rule.when.region && (!rule.when.serviceTier || rule.when.serviceTier === 'standard')
    if (isThreshold) {
      values.thresholdTokens = rule.when?.minPromptTokens ?? null
      if (rule.meter === 'input') values.thresholdInput = rule.usdPerMillion
      if (rule.meter === 'output') values.thresholdOutput = rule.usdPerMillion
    }
  }
  return values
}

export function PriceOverrideDrawer({ open, prefill, onOpenChange, onSaved }: Props) {
  const t = useT()

  const rateSchema = z
    .string()
    .trim()
    .optional()
    .refine((value) => !value || DECIMAL.test(value), { message: t('agent_orchestrator.pricing.errors.invalidRate') })

  const formSchema = z.object({
    provider: z.string().trim().min(1, t('agent_orchestrator.pricing.errors.providerRequired')).regex(/^[a-z0-9._-]+$/, t('agent_orchestrator.pricing.errors.invalidProvider')),
    model: z.string().trim().min(1, t('agent_orchestrator.pricing.errors.modelRequired')).regex(/^[A-Za-z0-9._:@/-]+$/, t('agent_orchestrator.pricing.errors.invalidModel')),
    rate_input: z.string().trim().regex(DECIMAL, t('agent_orchestrator.pricing.errors.inputRequired')),
    rate_output: z.string().trim().regex(DECIMAL, t('agent_orchestrator.pricing.errors.outputRequired')),
    rate_cache_read: rateSchema,
    rate_cache_write_5m: rateSchema,
    rate_cache_write_1h: rateSchema,
    rate_reasoning: rateSchema,
    rate_request: rateSchema,
    thresholdInput: rateSchema,
    thresholdOutput: rateSchema,
  }).passthrough()

  const rateField = (meter: StandardMeter, required = false): CrudField => ({
    id: `rate_${meter}`,
    label: t(`agent_orchestrator.pricing.meter.${meter}`),
    type: 'text',
    placeholder: '0.00',
    required,
    description: meter === 'request' ? t('agent_orchestrator.pricing.form.perMillionRequests') : undefined,
  })

  const fields: CrudField[] = [
    { id: 'provider', label: t('agent_orchestrator.pricing.form.provider'), type: 'text', required: true, placeholder: 'openai' },
    { id: 'model', label: t('agent_orchestrator.pricing.form.model'), type: 'text', required: true, placeholder: 'gpt-6.1-sol' },
    { id: 'effectiveFrom', label: t('agent_orchestrator.pricing.form.effectiveFrom'), type: 'datetime-local', description: t('agent_orchestrator.pricing.form.effectiveFromHelp') },
    { id: 'contextWindow', label: t('agent_orchestrator.pricing.form.contextWindow'), type: 'number' },
    rateField('input', true),
    rateField('output', true),
    rateField('cache_read'),
    rateField('cache_write_5m'),
    rateField('cache_write_1h'),
    rateField('reasoning'),
    rateField('request'),
    { id: 'thresholdTokens', label: t('agent_orchestrator.pricing.form.thresholdTokens'), type: 'number', description: t('agent_orchestrator.pricing.form.thresholdHelp') },
    { id: 'thresholdInput', label: t('agent_orchestrator.pricing.form.thresholdInput'), type: 'text', placeholder: '0.00' },
    { id: 'thresholdOutput', label: t('agent_orchestrator.pricing.form.thresholdOutput'), type: 'text', placeholder: '0.00' },
    { id: 'notes', label: t('agent_orchestrator.pricing.form.notes'), type: 'textarea', description: t('agent_orchestrator.pricing.form.notesHelp') },
  ]

  const groups: CrudFormGroup[] = [
    { id: 'model', title: t('agent_orchestrator.pricing.form.groupModel'), column: 1, fields: ['provider', 'model', 'effectiveFrom', 'contextWindow'] },
    {
      id: 'rates',
      title: t('agent_orchestrator.pricing.form.groupRates'),
      description: t('agent_orchestrator.pricing.form.groupRatesHelp'),
      column: 1,
      fields: STANDARD_METERS.map((meter) => `rate_${meter}`),
    },
    {
      id: 'threshold',
      title: t('agent_orchestrator.pricing.form.groupThreshold'),
      column: 1,
      fields: ['thresholdTokens', 'thresholdInput', 'thresholdOutput'],
    },
    { id: 'notes', title: t('agent_orchestrator.pricing.form.groupNotes'), column: 1, fields: ['notes'] },
  ]

  const buildBody = (values: FormValues) => {
    const rules: PriceRule[] = []
    for (const meter of STANDARD_METERS) {
      const rate = readRate(values, meter)
      if (rate) rules.push({ meter: meter as PriceMeter, usdPerMillion: rate })
    }
    const threshold = toPositiveInt(values.thresholdTokens)
    const thresholdInput = values.thresholdInput?.trim()
    const thresholdOutput = values.thresholdOutput?.trim()
    if ((thresholdInput || thresholdOutput) && !threshold) {
      const message = t('agent_orchestrator.pricing.errors.thresholdRequired')
      throw createCrudFormError(message, { thresholdTokens: message })
    }
    if (threshold && thresholdInput) rules.push({ meter: 'input', usdPerMillion: thresholdInput, when: { minPromptTokens: threshold } })
    if (threshold && thresholdOutput) rules.push({ meter: 'output', usdPerMillion: thresholdOutput, when: { minPromptTokens: threshold } })
    const effectiveFrom = values.effectiveFrom ? new Date(values.effectiveFrom) : null
    return {
      provider: values.provider.trim(),
      model: values.model.trim(),
      rules,
      effectiveFrom: effectiveFrom && !Number.isNaN(effectiveFrom.getTime()) ? effectiveFrom.toISOString() : undefined,
      contextWindow: toPositiveInt(values.contextWindow),
      notes: values.notes?.trim() || null,
    }
  }

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent side="right">
        <DrawerHeader leading={<CircleDollarSign className="size-5" />}>
          <DrawerTitle>{t('agent_orchestrator.pricing.form.title')}</DrawerTitle>
          <DrawerDescription>{t('agent_orchestrator.pricing.form.description')}</DrawerDescription>
        </DrawerHeader>
        <DrawerBody>
          {open ? (
            <CrudForm<FormValues>
              embedded
              key={prefill ? `${prefill.provider}/${prefill.model}` : 'new'}
              fields={fields}
              groups={groups}
              initialValues={initialFromPrefill(prefill)}
              schema={formSchema}
              submitLabel={t('agent_orchestrator.pricing.form.submit')}
              disableOptimisticLock
              onSubmit={async (values) => {
                await createCrud('agent_orchestrator/pricing/overrides', buildBody(values))
                flash(t('agent_orchestrator.pricing.flash.saved'), 'success')
                onOpenChange(false)
                onSaved()
              }}
            />
          ) : null}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  )
}

export default PriceOverrideDrawer
