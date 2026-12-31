/**
 * Display label of a report parameter. `labelKey` is either an i18n key
 * (`module.params.minValue.label`) or the label the author typed in the
 * builder ("Minimum value"): a known key shows its translation, anything else
 * shows the typed text. Parameters without a label show their key.
 */

type Translate = (key: string, fallback: string) => string

export type LabelledParameter = { key: string; labelKey?: string | null }

export function parameterDisplayLabel(param: LabelledParameter, translate: Translate): string {
  const labelKey = typeof param.labelKey === 'string' ? param.labelKey.trim() : ''
  return labelKey ? translate(labelKey, labelKey) : param.key
}

/**
 * Labels of a comma separated list of parameter keys (run errors name the
 * keys, e.g. `"min_value, owner"`). Unknown keys stay as they are.
 */
export function parameterKeysLabel(keys: string | null | undefined, parameters: readonly LabelledParameter[], translate: Translate): string {
  if (!keys) return ''
  return keys
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key.length > 0)
    .map((key) => {
      const param = parameters.find((entry) => entry.key === key)
      return param ? parameterDisplayLabel(param, translate) : key
    })
    .join(', ')
}

export type ParameterChoice = { value: string; label: string }

/**
 * Choices of a value picker built from `GET /api/reports/datasets/:id/values`
 * items (`{ value, label }`, fk labels resolved by the server). The current
 * value is always offered so the picker can show it: under `currentLabel`
 * (e.g. "Loading…" while the list loads), else under its raw value when no
 * label is known.
 */
export function parameterChoices(
  items: ReadonlyArray<{ value: unknown; label?: string | null }>,
  current: unknown,
  currentLabel?: string,
): ParameterChoice[] {
  const out: ParameterChoice[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (item.value === null || item.value === undefined || typeof item.value === 'object') continue
    const value = String(item.value)
    if (!value || seen.has(value)) continue
    seen.add(value)
    const label = typeof item.label === 'string' && item.label.trim() ? item.label : value
    out.push({ value, label })
  }
  if ((typeof current === 'string' || typeof current === 'number') && String(current) && !seen.has(String(current))) {
    out.push({ value: String(current), label: currentLabel ?? String(current) })
  }
  return out
}
