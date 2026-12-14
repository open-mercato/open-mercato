import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { IntegrationCredentialField } from '@open-mercato/shared/modules/integrations/types'

export function translateCredentialFields(
  fields: IntegrationCredentialField[],
  schemaId: string,
  t: TranslateFn,
): IntegrationCredentialField[] {
  return fields.map((field) => {
    const prefix = `${schemaId}.credentials.${field.key}`
    const resolveCopy = (part: string, literal: string, explicitKey?: string) => {
      const fallback = t(`${prefix}.${part}`, literal)
      return explicitKey ? t(explicitKey, fallback) : fallback
    }
    let translated = {
      ...field,
      label: resolveCopy('label', field.label, field.labelKey),
      ...(field.helpText || field.helpTextKey ? { helpText: resolveCopy('helpText', field.helpText ?? '', field.helpTextKey) } : {}),
      ...(field.placeholder || field.placeholderKey ? { placeholder: resolveCopy('placeholder', field.placeholder ?? '', field.placeholderKey) } : {}),
    }
    if (field.helpDetails) {
      const guide = field.helpDetails
      translated = {
        ...translated,
        helpDetails: {
          ...guide,
          title: t(`${prefix}.helpDetails.title`, guide.title),
          summary: t(`${prefix}.helpDetails.summary`, guide.summary),
          dashboardPathLabel: t(`${prefix}.helpDetails.dashboardPathLabel`, guide.dashboardPathLabel),
          steps: guide.steps.map((step, index) => t(`${prefix}.helpDetails.steps.${index}`, step)),
          ...(guide.localDevelopment ? {
            localDevelopment: {
              ...guide.localDevelopment,
              ...(guide.localDevelopment.note ? {
                note: t(`${prefix}.helpDetails.localDevelopment.note`, guide.localDevelopment.note),
              } : {}),
            },
          } : {}),
        },
      }
    }
    if (field.type === 'select') {
      return {
        ...translated,
        type: field.type,
        options: field.options.map((option) => ({
          ...option,
          label: resolveCopy(`options.${option.value}`, option.label, option.labelKey),
        })),
      }
    }
    return translated
  })
}
