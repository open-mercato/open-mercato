export function projectClientEventPayload(
  payload: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(
    fields.filter((field) => Object.hasOwn(payload, field)).map((field) => [field, payload[field]]),
  )
}
