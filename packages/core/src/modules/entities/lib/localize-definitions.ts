import type { AwilixContainer } from 'awilix'
import type { TranslationOverlayFn } from '@open-mercato/shared/lib/localization/overlay-plugin'

const FIELD_DEFINITION_TYPE = 'entities:custom_field_def'

type LocalizableDefinition = {
  entityId: string
  key: string
  label: string
  description?: string
  options?: Array<{ value: string; label: string }>
}

type LocalizeDefinitionsOptions = {
  overlay: TranslationOverlayFn
  locale: string
  tenantId: string
  organizationId: string | null
  container: AwilixContainer
}

const optionField = (value: string) => `options.${value}.label`

function toTranslatableRecord(definition: LocalizableDefinition): Record<string, unknown> {
  const record: Record<string, unknown> = {
    id: `${definition.entityId}:${definition.key}`,
    label: definition.label,
    description: definition.description ?? null,
    configJson: { options: definition.options ?? [] },
  }
  for (const option of definition.options ?? []) record[optionField(option.value)] = option.label
  return record
}

function readText(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field]
  return typeof value === 'string' && value.trim() ? value : undefined
}

function applyTranslatedRecord<TDefinition extends LocalizableDefinition>(
  definition: TDefinition,
  record: Record<string, unknown>,
): TDefinition {
  return {
    ...definition,
    label: readText(record, 'label') ?? definition.label,
    description: readText(record, 'description') ?? definition.description,
    options: definition.options?.map((option) => ({
      ...option,
      label: readText(record, optionField(option.value)) ?? option.label,
    })),
  }
}

/**
 * Applies the translations saved with "Translate field". They are stored for one organization or,
 * when no organization is selected, for the whole tenant; the organization's own text wins.
 */
export async function localizeFieldDefinitions<TDefinition extends LocalizableDefinition>(
  definitions: TDefinition[],
  { overlay, locale, tenantId, organizationId, container }: LocalizeDefinitionsOptions,
): Promise<TDefinition[]> {
  let localized = definitions
  if (!localized.length) return localized
  for (const scopeOrganizationId of organizationId ? [null, organizationId] : [null]) {
    const records = await overlay(localized.map(toTranslatableRecord), {
      entityType: FIELD_DEFINITION_TYPE,
      locale,
      tenantId,
      organizationId: scopeOrganizationId,
      container,
    })
    localized = localized.map((definition, index) => applyTranslatedRecord(definition, records[index] ?? {}))
  }
  return localized
}
