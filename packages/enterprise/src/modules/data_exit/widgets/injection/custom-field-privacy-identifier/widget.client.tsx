'use client'

import * as React from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import {
  DEFAULT_PRIVACY_CUSTOM_FIELD_ENTITY_TO_SUBJECT_KIND,
  PLATFORM_PRIVACY_IDENTIFIER_KINDS,
} from '@open-mercato/shared/modules/privacy'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'

type CustomFieldDefinitionLike = {
  key: string
  kind: string
  configJson?: Record<string, unknown>
}

type FieldDefinitionInjectionContext = {
  entityId?: string
  definition?: CustomFieldDefinitionLike
  onChange?: (patch: Partial<CustomFieldDefinitionLike>) => void
}

type IdentifierKindOption = {
  kind: string
  label: string
  labelKey?: string
}

const NONE_VALUE = '__none__'
const SUPPORTED_FIELD_KINDS = new Set(['text', 'multiline', 'integer'])
const ENTITIES_SUPPORTED_IDENTIFIER_KINDS = new Set(['national_id', 'tax_id', 'email', 'phone'])
const DEFAULT_SUPPORTED_ENTITY_IDS = new Set<string>([
  ...Object.keys(DEFAULT_PRIVACY_CUSTOM_FIELD_ENTITY_TO_SUBJECT_KIND),
  'customers:customer_person_profile',
])

type LoadedIdentifierMetadata = {
  options: IdentifierKindOption[]
  supportedEntityIds: ReadonlySet<string>
}

function formatKindFallback(kind: string): string {
  const leaf = kind.includes('.') ? kind.slice(kind.indexOf('.') + 1) : kind
  return leaf
    .split('_')
    .filter(Boolean)
    .map((part) => (part === 'id' ? 'ID' : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ')
}

const DEFAULT_IDENTIFIER_OPTIONS: IdentifierKindOption[] = PLATFORM_PRIVACY_IDENTIFIER_KINDS
  .filter((entry) => ENTITIES_SUPPORTED_IDENTIFIER_KINDS.has(entry.kind))
  .map((entry) => ({
    kind: entry.kind,
    labelKey: entry.labelKey,
    label: formatKindFallback(entry.kind),
  }))

let cachedIdentifierKindsPromise: Promise<LoadedIdentifierMetadata> | null = null

export function resetIdentifierKindsCacheForTests() {
  cachedIdentifierKindsPromise = null
}

function loadIdentifierKinds(): Promise<LoadedIdentifierMetadata> {
  if (!cachedIdentifierKindsPromise) {
    cachedIdentifierKindsPromise = apiCall<{
      items?: Array<{ kind?: string; label?: string; modules?: string[] }>
      supportedEntityIds?: string[]
    }>(
      '/api/data_exit/subjects/identifier-kinds',
      undefined,
      { fallback: { items: [] } },
    )
      .then((call) => {
        const merged = new Map<string, IdentifierKindOption>()
        for (const option of DEFAULT_IDENTIFIER_OPTIONS) {
          merged.set(option.kind, option)
        }
        if (call.ok && Array.isArray(call.result?.items)) {
          for (const item of call.result.items) {
            if (
              typeof item.kind === 'string' &&
              item.kind.trim() &&
              Array.isArray(item.modules) &&
              item.modules.includes('entities')
            ) {
              const kind = item.kind.trim()
              if (!merged.has(kind)) {
                merged.set(kind, {
                  kind,
                  label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : kind,
                })
              }
            }
          }
        }
        const supportedEntityIds = new Set<string>(DEFAULT_SUPPORTED_ENTITY_IDS)
        if (call.ok && Array.isArray(call.result?.supportedEntityIds)) {
          for (const id of call.result.supportedEntityIds) {
            if (typeof id === 'string' && id.trim()) {
              supportedEntityIds.add(id.trim())
            }
          }
        }
        return {
          options: Array.from(merged.values()),
          supportedEntityIds,
        }
      })
      .catch(() => ({
        options: DEFAULT_IDENTIFIER_OPTIONS,
        supportedEntityIds: DEFAULT_SUPPORTED_ENTITY_IDS,
      }))
  }
  return cachedIdentifierKindsPromise
}

export default function CustomFieldPrivacyIdentifierWidget({ context }: InjectionWidgetComponentProps) {
  const t = useT()
  const typedContext = (context ?? {}) as FieldDefinitionInjectionContext
  const entityId = typeof typedContext.entityId === 'string' ? typedContext.entityId.trim() : ''
  const definition = typedContext.definition
  const onChange = typedContext.onChange

  const [options, setOptions] = React.useState<IdentifierKindOption[]>(DEFAULT_IDENTIFIER_OPTIONS)
  const [supportedEntityIds, setSupportedEntityIds] = React.useState<ReadonlySet<string>>(DEFAULT_SUPPORTED_ENTITY_IDS)
  const [isLoading, setIsLoading] = React.useState(false)

  const currentKind =
    typeof definition?.configJson?.privacyIdentifierKind === 'string'
      ? definition.configJson.privacyIdentifierKind.trim()
      : ''

  const entitySupported = !entityId || supportedEntityIds.has(entityId)
  const shouldRender = Boolean(
    definition &&
    typeof onChange === 'function' &&
    (currentKind || (SUPPORTED_FIELD_KINDS.has(definition.kind) && entitySupported)),
  )

  React.useEffect(() => {
    if (!shouldRender) return
    let active = true
    setIsLoading(true)
    void loadIdentifierKinds()
      .then((loaded) => {
        if (active) {
          setOptions(loaded.options)
          setSupportedEntityIds(loaded.supportedEntityIds)
        }
      })
      .finally(() => {
        if (active) setIsLoading(false)
      })
    return () => {
      active = false
    }
  }, [shouldRender])

  const optionList = React.useMemo(() => {
    if (!currentKind || options.some((option) => option.kind === currentKind)) {
      return options
    }
    return [...options, { kind: currentKind, label: currentKind }]
  }, [currentKind, options])

  if (!shouldRender || !definition || typeof onChange !== 'function') {
    return null
  }

  const handleSelectChange = (value: string) => {
    const nextConfig: Record<string, unknown> = { ...(definition.configJson || {}) }
    if (!value || value === NONE_VALUE) {
      delete nextConfig.privacyIdentifierKind
    } else {
      nextConfig.privacyIdentifierKind = value
    }
    onChange({ configJson: nextConfig })
  }

  return (
    <div
      className="mt-3 pt-3 border-t"
      data-testid="custom-field-privacy-identifier-widget"
    >
      <FormField
        label={t('data_exit.customFieldWidget.label', 'GDPR subject identifier')}
        description={t(
          'data_exit.customFieldWidget.description',
          'Allow GDPR subject export to locate records by this custom field (including encrypted values).',
        )}
      >
        <div className="flex items-center gap-2">
          <Select
            value={currentKind || NONE_VALUE}
            onValueChange={handleSelectChange}
            disabled={isLoading}
          >
            <SelectTrigger
              size="sm"
              className="max-w-sm"
              aria-label={t('data_exit.customFieldWidget.label', 'GDPR subject identifier')}
            >
              <SelectValue placeholder={t('data_exit.customFieldWidget.none', 'Not a subject identifier')} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE_VALUE}>
                {t('data_exit.customFieldWidget.none', 'Not a subject identifier')}
              </SelectItem>
              {optionList.map((option) => (
                <SelectItem key={option.kind} value={option.kind}>
                  {t(option.labelKey ?? `data_exit.subject.identifierKinds.${option.kind}`, option.label)} ({option.kind})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {isLoading ? <Spinner className="size-3.5 text-muted-foreground" /> : null}
        </div>
      </FormField>
    </div>
  )
}
