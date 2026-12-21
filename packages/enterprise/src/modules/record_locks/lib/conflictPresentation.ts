type Translate = (key: string, fallback: string) => string

export function conflictFieldLabel(resource: string | null | undefined, field: string, translate: Translate): string {
  const section = resource === 'customers.deal' ? 'deals'
    : resource === 'customers.person' ? 'people'
      : resource === 'customers.company' ? 'companies' : null
  const name = field.replace(/^snapshot\./, '').replace(/^(entity|profile|deal|person|company)\./, '')
  if (!section || !/^[a-z][a-zA-Z0-9_]*$/.test(name) || name.startsWith('cf_')) return field
  const key = `customers.${section}.list.columns.${name}`
  const label = translate(key, '')
  return label && label !== key ? label : field
}
