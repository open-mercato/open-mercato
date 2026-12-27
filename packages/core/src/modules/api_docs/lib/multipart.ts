type MultipartSchema = {
  properties?: Record<string, { format?: string; example?: unknown; default?: unknown }>
  required?: string[]
}

export function multipartFields(schema?: MultipartSchema, example?: Record<string, unknown>) {
  const properties = schema?.properties ?? {}
  const names = new Set([...Object.keys(properties), ...Object.keys(example ?? {})])
  if (!names.size) names.add('file')
  return Array.from(names, (name) => {
    const property = properties[name]
    const file = name === 'file' || property?.format === 'binary'
    const value = example?.[name] ?? property?.example ?? property?.default
    return {
      name,
      file,
      required: schema?.required?.includes(name) ?? file,
      initial: file || value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value),
    }
  })
}

export function multipartBody(fields: ReturnType<typeof multipartFields>, values: ReadonlyMap<string, string | File>) {
  const body = new FormData()
  for (const field of fields) {
    const value = values.get(field.name) ?? field.initial
    if (value !== '') body.append(field.name, value)
  }
  return body
}
