import type { SearchBuildContext, SearchIndexSource, SearchModuleConfig, SearchResultPresenter } from '@open-mercato/shared/modules/search'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  EUDR_EVIDENCE_SUBMISSION_ENTITY_ID,
  EUDR_PLOT_ENTITY_ID,
  EUDR_STATEMENT_ENTITY_ID,
  buildEudrEvidenceSubmissionCitationLabel,
  buildEudrEvidenceSubmissionHref,
  buildEudrPlotHref,
  buildEudrStatementCitationLabel,
  buildEudrStatementHref,
  normalizeRecordText,
  readRecordText,
  resolveEvidenceSubmissionSupplierName,
} from './lib/recordLinks'

function assertTenantContext(ctx: SearchBuildContext): void {
  if (typeof ctx.tenantId !== 'string' || ctx.tenantId.length === 0) {
    throw new Error('[internal] [search.eudr] Missing tenantId in search build context')
  }
}

function formatSubtitle(...parts: Array<unknown>): string | undefined {
  const text = parts
    .map((part) => normalizeRecordText(part))
    .filter((value): value is string => Boolean(value))
  if (!text.length) return undefined
  return text.join(' · ')
}

function appendLine(lines: string[], label: string, value: unknown) {
  const text = normalizeRecordText(value)
  if (!text) return
  lines.push(`${label}: ${text}`)
}

function friendlyLabel(input: string): string {
  return input
    .replace(/^cf:/, '')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, (_match, firstChar, secondChar) => `${firstChar} ${secondChar}`)
    .replace(/\b\w/g, (character) => character.toUpperCase())
}

function appendCustomFieldLines(lines: string[], customFields: Record<string, unknown>) {
  for (const [key, value] of Object.entries(customFields)) {
    if (value === null || value === undefined) continue
    appendLine(lines, friendlyLabel(key), value)
  }
}

function buildIndexSource(
  ctx: SearchBuildContext,
  presenter: SearchResultPresenter,
  lines: string[],
): SearchIndexSource | null {
  appendCustomFieldLines(lines, ctx.customFields)
  if (!lines.length) return null
  return {
    text: lines,
    presenter,
    checksumSource: { record: ctx.record, customFields: ctx.customFields },
  }
}

function translateToken(translate: TranslateFn, prefix: string, value: string | null): string | null {
  if (!value) return null
  return translate(`${prefix}.${value}`, value)
}

function buildStatementPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const title = buildEudrStatementCitationLabel(record) ?? translate('eudr.common.recordUnavailable')
  const subtitle = formatSubtitle(
    readRecordText(record, 'reference_number', 'referenceNumber'),
    translateToken(translate, 'eudr.commodity', readRecordText(record, 'commodity')),
  )
  return { title, subtitle, icon: 'file-check' }
}

function buildPlotPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const title = readRecordText(record, 'name') ?? translate('eudr.common.recordUnavailable')
  const subtitle = formatSubtitle(
    readRecordText(record, 'origin_country', 'originCountry'),
    translateToken(translate, 'eudr.plotType', readRecordText(record, 'plot_type', 'plotType')),
  )
  return { title, subtitle, icon: 'map-pin' }
}

function buildSubmissionPresenter(translate: TranslateFn, record: Record<string, unknown>): SearchResultPresenter {
  const label = translate('eudr.search.badge.submission', 'Evidence submission')
  const supplierName = resolveEvidenceSubmissionSupplierName(record)
  const title = buildEudrEvidenceSubmissionCitationLabel(record, label) ?? translate('eudr.common.recordUnavailable')
  const subtitle = formatSubtitle(
    supplierName,
    translateToken(translate, 'eudr.submissionStatus', readRecordText(record, 'status')),
  )
  return { title, subtitle, icon: 'package' }
}

export const searchConfig: SearchModuleConfig = {
  entities: [
    {
      entityId: EUDR_STATEMENT_ENTITY_ID,
      enabled: true,
      priority: 8,
      fieldPolicy: {
        searchable: ['title', 'reference_number', 'commodity'],
        excluded: ['notes'],
      },
      buildSource: async (ctx) => {
        assertTenantContext(ctx)
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Title', record.title)
        appendLine(lines, 'Reference number', record.reference_number ?? record.referenceNumber)
        appendLine(lines, 'Commodity', record.commodity)
        return buildIndexSource(ctx, buildStatementPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildStatementPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildEudrStatementHref(ctx.record.id),
      aclFeatures: ['eudr.statements.view'],
    },
    {
      entityId: EUDR_PLOT_ENTITY_ID,
      enabled: true,
      priority: 7,
      fieldPolicy: {
        searchable: ['name', 'external_id', 'origin_country'],
        excluded: ['producer_name'],
      },
      buildSource: async (ctx) => {
        assertTenantContext(ctx)
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Name', record.name)
        appendLine(lines, 'External ID', record.external_id ?? record.externalId)
        appendLine(lines, 'Origin country', record.origin_country ?? record.originCountry)
        return buildIndexSource(ctx, buildPlotPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildPlotPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildEudrPlotHref(ctx.record.id),
      aclFeatures: ['eudr.plots.view'],
    },
    {
      entityId: EUDR_EVIDENCE_SUBMISSION_ENTITY_ID,
      enabled: true,
      priority: 6,
      fieldPolicy: {
        searchable: ['batch_number', 'commodity'],
        excluded: ['producer_name', 'notes'],
      },
      buildSource: async (ctx) => {
        assertTenantContext(ctx)
        const { t: translate } = await resolveTranslations()
        const record = ctx.record
        const lines: string[] = []
        appendLine(lines, 'Batch number', record.batch_number ?? record.batchNumber)
        appendLine(lines, 'Commodity', record.commodity)
        appendLine(lines, 'Supplier', resolveEvidenceSubmissionSupplierName(record))
        return buildIndexSource(ctx, buildSubmissionPresenter(translate, record), lines)
      },
      formatResult: async (ctx) => {
        const { t: translate } = await resolveTranslations()
        return buildSubmissionPresenter(translate, ctx.record)
      },
      resolveUrl: async (ctx) => buildEudrEvidenceSubmissionHref(ctx.record.id),
      aclFeatures: ['eudr.submissions.view'],
    },
  ],
}

export default searchConfig
export const config = searchConfig
