type JsonRecord = Record<string, unknown>

export type RoleDeclaringFormVersion = {
  roles?: readonly unknown[] | null
  schema?: JsonRecord | null
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Union the persisted `roles` column with the schema's `x-om-roles`. Both are
 * authoritative declarations; the column can lag the schema if a publish
 * predates the roles-sync, so a role declared in the published schema must
 * never be rejected at runtime.
 */
export function readDeclaredRoles(formVersion: RoleDeclaringFormVersion): string[] {
  const declared = new Set<string>()
  const roles = formVersion.roles
  if (Array.isArray(roles)) {
    for (const entry of roles) if (typeof entry === 'string') declared.add(entry)
  }
  const fromSchema = isRecord(formVersion.schema) ? formVersion.schema['x-om-roles'] : undefined
  if (Array.isArray(fromSchema)) {
    for (const entry of fromSchema) if (typeof entry === 'string') declared.add(entry)
  }
  return Array.from(declared)
}

export function readDefaultActorRole(formVersion: Pick<RoleDeclaringFormVersion, 'schema'>): string | null {
  const value = isRecord(formVersion.schema) ? formVersion.schema['x-om-default-actor-role'] : undefined
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Resolves the initial actor role for a public form view or submission start:
 * explicit invitation/caller role first, then the form version's default actor
 * role (`x-om-default-actor-role`), then the first declared role.
 */
export function resolveInitialActorRole(
  formVersion: RoleDeclaringFormVersion,
  initialRole?: string | null,
): string | null {
  return initialRole ?? readDefaultActorRole(formVersion) ?? readDeclaredRoles(formVersion)[0] ?? null
}

export function sliceFormDefinition(
  schema: JsonRecord,
  uiSchema: JsonRecord,
  visibleFieldKeys: ReadonlySet<string>,
): { schema: JsonRecord; uiSchema: JsonRecord } {
  const sourceProperties = isRecord(schema.properties) ? schema.properties : {}
  const propertyKeys = new Set(Object.keys(sourceProperties))
  const properties = Object.fromEntries(
    Object.entries(sourceProperties).filter(([fieldKey]) => visibleFieldKeys.has(fieldKey)),
  )
  const required = Array.isArray(schema.required)
    ? schema.required.filter(
        (fieldKey): fieldKey is string =>
          typeof fieldKey === 'string' && visibleFieldKeys.has(fieldKey),
      )
    : undefined
  const sections = Array.isArray(schema['x-om-sections'])
    ? schema['x-om-sections']
        .filter(isRecord)
        .map((section) => ({
          ...section,
          fieldKeys: Array.isArray(section.fieldKeys)
            ? section.fieldKeys.filter(
                (fieldKey): fieldKey is string =>
                  typeof fieldKey === 'string' && visibleFieldKeys.has(fieldKey),
              )
            : [],
        }))
        .filter((section) => section.fieldKeys.length > 0)
    : undefined
  const slicedSchema: JsonRecord = { ...schema, properties }
  if (required !== undefined) slicedSchema.required = required
  if (sections !== undefined) slicedSchema['x-om-sections'] = sections

  const slicedUiSchema = Object.fromEntries(
    Object.entries(uiSchema).filter(
      ([key]) => !propertyKeys.has(key) || visibleFieldKeys.has(key),
    ),
  )
  const order = slicedUiSchema['ui:order']
  if (Array.isArray(order)) {
    slicedUiSchema['ui:order'] = order.filter(
      (key) => key === '*' || (typeof key === 'string' && visibleFieldKeys.has(key)),
    )
  }

  return { schema: slicedSchema, uiSchema: slicedUiSchema }
}
