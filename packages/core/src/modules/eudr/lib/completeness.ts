import type { EntityManager } from '@mikro-orm/postgresql'
import { EudrPlot } from '../data/entities'
import { validatedGeolocations } from './geometry'

export const COMPLETENESS_DIMENSIONS = ['origin_country', 'geolocation', 'quantity', 'harvest_period', 'producer', 'documents'] as const
export const REQUIRED_DIMENSIONS = COMPLETENESS_DIMENSIONS
export type CompletenessDimension = (typeof COMPLETENESS_DIMENSIONS)[number]

export type CompletenessInput = {
  originCountry?: string | null
  geolocation?: unknown
  quantityKg?: string | number | null
  harvestFrom?: Date | string | null
  harvestTo?: Date | string | null
  producerName?: string | null
  attachmentIds?: string[] | null
}

export type CompletenessContext = {
  linkedAttachmentCount?: number
  activePlotCount?: number
}

export type CompletenessResult = { score: number; missingFields: CompletenessDimension[] }

function isOriginCountryComplete(value: string | null | undefined): boolean {
  return typeof value === 'string' && /^[A-Za-z]{2}$/.test(value.trim())
}

function isQuantityComplete(value: string | number | null | undefined): boolean {
  if (typeof value !== 'string' && typeof value !== 'number') return false
  const quantity = Number(value)
  return Number.isFinite(quantity) && quantity > 0
}

function parseDate(value: Date | string | null | undefined): Date | null {
  if (value == null) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function isHarvestPeriodComplete(harvestFrom: Date | string | null | undefined, harvestTo: Date | string | null | undefined): boolean {
  const parsedHarvestFrom = parseDate(harvestFrom)
  const parsedHarvestTo = parseDate(harvestTo)
  return parsedHarvestFrom !== null && parsedHarvestTo !== null && parsedHarvestFrom <= parsedHarvestTo
}

function isProducerComplete(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

export function computeCompleteness(input: CompletenessInput, context: CompletenessContext = {}): CompletenessResult {
  const completionByDimension: Record<CompletenessDimension, boolean> = {
    origin_country: isOriginCountryComplete(input.originCountry),
    geolocation: validatedGeolocations(input.geolocation).length > 0 || (context.activePlotCount ?? 0) > 0,
    quantity: isQuantityComplete(input.quantityKg),
    harvest_period: isHarvestPeriodComplete(input.harvestFrom, input.harvestTo),
    producer: isProducerComplete(input.producerName),
    documents: (context.linkedAttachmentCount ?? 0) > 0,
  }

  const missingFields = COMPLETENESS_DIMENSIONS.filter((dimension) => !completionByDimension[dimension])
  const metCount = COMPLETENESS_DIMENSIONS.length - missingFields.length
  const score = Math.round((metCount / COMPLETENESS_DIMENSIONS.length) * 100)

  return { score, missingFields }
}

export function computeSubmissionCompleteness(input: CompletenessInput, context?: CompletenessContext): CompletenessResult {
  return computeCompleteness(input, context)
}

export async function countActivePlots(
  em: EntityManager,
  submission: { supplierEntityId?: string; originCountry?: string | null; plotIds?: string[] | null; tenantId: string; organizationId: string },
): Promise<number> {
  const plotIds = Array.from(new Set(Array.isArray(submission.plotIds) ? submission.plotIds : []))
  if (plotIds.length === 0) return 0
  const active = await em.count(EudrPlot, {
    supplierEntityId: submission.supplierEntityId,
    originCountry: submission.originCountry ?? '',
    id: { $in: plotIds },
    tenantId: submission.tenantId,
    organizationId: submission.organizationId,
    deletedAt: null,
    isActive: true,
  })
  return active === plotIds.length ? active : 0
}

export const HARVEST_CUTOFF_DATE = new Date('2020-12-31T23:59:59.999Z')

export function computeHarvestCutoffWarning(
  harvestFrom: Date | string | null | undefined,
  harvestTo: Date | string | null | undefined,
): 'harvest_before_cutoff' | null {
  const windowEnd = parseDate(harvestTo) ?? parseDate(harvestFrom)
  if (!windowEnd) return null
  return windowEnd.getTime() <= HARVEST_CUTOFF_DATE.getTime() ? 'harvest_before_cutoff' : null
}
