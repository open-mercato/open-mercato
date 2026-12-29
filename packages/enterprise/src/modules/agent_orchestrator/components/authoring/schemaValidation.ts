import { buildManagedProposalSchema, type AuthoringResultKind, type VisualFieldRow, type VisualFieldType } from './types'

const UNSUPPORTED_KEYWORDS = new Set([
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  '$ref',
  'format',
  'patternProperties',
  'pattern',
  'additionalItems',
  'propertyNames',
  'if',
  'then',
  'else',
])

const ALLOWED_PRIMITIVES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateNodeSubset(node: unknown, path: string, depth: number, errors: string[]): void {
  if (depth > 8) {
    errors.push(`${path}: nesting depth exceeds maximum of 8`)
    return
  }
  if (!isRecord(node)) {
    errors.push(`${path}: schema node must be an object`)
    return
  }
  for (const keyword of Object.keys(node)) {
    if (UNSUPPORTED_KEYWORDS.has(keyword)) {
      errors.push(`${path}: unsupported JSON Schema keyword "${keyword}"`)
    }
  }
  const type = node.type
  if (type !== undefined && (typeof type !== 'string' || !ALLOWED_PRIMITIVES.has(type))) {
    errors.push(`${path}: unsupported type "${String(type)}"`)
  }
  if (isRecord(node.properties)) {
    for (const [key, child] of Object.entries(node.properties)) {
      validateNodeSubset(child, `${path}.properties.${key}`, depth + 1, errors)
    }
  }
  if (node.items !== undefined) {
    validateNodeSubset(node.items, `${path}.items`, depth + 1, errors)
  }
}

export function validateOutcomeSchemaClient(
  schema: unknown,
  resultKind: AuthoringResultKind,
  allowedActions: readonly string[],
): string[] {
  const errors: string[] = []
  validateNodeSubset(schema, 'outcomeSchema', 1, errors)
  if (errors.length > 0 || !isRecord(schema)) return errors

  if (resultKind === 'proposal') {
    const req = new Set(Array.isArray(schema.required) ? schema.required : [])
    const props = isRecord(schema.properties) ? schema.properties : {}
    if (schema.type !== 'object' || schema.nullable === true || !req.has('options')) {
      errors.push('Proposal root must be a non-nullable object requiring "options"')
      return errors
    }
    const options = props.options
    if (!isRecord(options) || options.type !== 'array' || options.nullable === true || !isRecord(options.items)) {
      errors.push('Proposal "options" must be a non-nullable array of objects')
      return errors
    }
    const optItem = options.items
    const optReq = new Set(Array.isArray(optItem.required) ? optItem.required : [])
    const optProps = isRecord(optItem.properties) ? optItem.properties : {}
    if (optItem.type !== 'object' || optItem.nullable === true || !optReq.has('actions')) {
      errors.push('Proposal "options.items" must be a non-nullable object requiring "actions"')
      return errors
    }
    const actions = optProps.actions
    if (
      !isRecord(actions) ||
      actions.type !== 'array' ||
      actions.nullable === true ||
      typeof actions.minItems !== 'number' ||
      actions.minItems < 1 ||
      !isRecord(actions.items)
    ) {
      errors.push('Proposal "actions" must be a non-nullable array with minItems >= 1')
      return errors
    }
    const actItem = actions.items
    const actReq = new Set(Array.isArray(actItem.required) ? actItem.required : [])
    const actProps = isRecord(actItem.properties) ? actItem.properties : {}
    if (!actReq.has('type') || !actReq.has('payload')) {
      errors.push('Proposal action items must require both "type" and "payload"')
    }
    const typeNode = actProps.type
    if (!isRecord(typeNode) || typeNode.nullable === true || (typeNode.type !== 'string' && typeof typeNode.const !== 'string')) {
      errors.push('Proposal action "type" must be a non-nullable string')
    } else if (allowedActions.length > 0) {
      const allowedSet = new Set(allowedActions)
      if (typeof typeNode.const === 'string') {
        if (!allowedSet.has(typeNode.const)) {
          errors.push(`Action type const "${typeNode.const}" is outside allowedActions`)
        }
      } else if (Array.isArray(typeNode.enum) && typeNode.enum.length > 0) {
        const bad = typeNode.enum.filter((v) => typeof v !== 'string' || !allowedSet.has(v))
        if (bad.length > 0) errors.push(`Action type enum values outside allowedActions: ${bad.join(', ')}`)
      } else {
        errors.push('When allowedActions is set, action "type" must declare a const or enum subset of allowedActions')
      }
    }
    const payload = actProps.payload
    if (
      !isRecord(payload) ||
      payload.type !== 'object' ||
      payload.nullable === true ||
      !isRecord(payload.properties) ||
      Object.keys(payload.properties).length === 0
    ) {
      errors.push('Proposal action "payload" must be a non-nullable object with at least one property')
    }
  }
  return errors
}

let fieldIdSeq = 0
export function nextVisualFieldId(): string {
  fieldIdSeq += 1
  return `vf_${fieldIdSeq}_${Math.random().toString(36).slice(2, 6)}`
}

export function extractProposalPayloadSchema(schema: Record<string, unknown>): Record<string, unknown> | null {
  try {
    const props = schema.properties as Record<string, unknown> | undefined
    const options = props?.options as Record<string, unknown> | undefined
    const optItem = options?.items as Record<string, unknown> | undefined
    const optProps = optItem?.properties as Record<string, unknown> | undefined
    const actions = optProps?.actions as Record<string, unknown> | undefined
    const actItem = actions?.items as Record<string, unknown> | undefined
    const actProps = actItem?.properties as Record<string, unknown> | undefined
    const payload = actProps?.payload
    return isRecord(payload) && payload.type === 'object' ? payload : null
  } catch {
    return null
  }
}

export function objectSchemaToVisualFields(
  schema: Record<string, unknown>,
  depth = 1,
): VisualFieldRow[] | null {
  if (!isRecord(schema) || schema.type !== 'object' || !isRecord(schema.properties)) return null
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : [])
  const rows: VisualFieldRow[] = []

  for (const [name, raw] of Object.entries(schema.properties)) {
    if (!isRecord(raw) || typeof raw.type !== 'string' || !ALLOWED_PRIMITIVES.has(raw.type)) {
      return null
    }
    const type = raw.type as VisualFieldType
    const row: VisualFieldRow = {
      id: nextVisualFieldId(),
      name,
      type,
      required: requiredSet.has(name),
      nullable: raw.nullable === true,
      description: typeof raw.description === 'string' ? raw.description : '',
    }
    if (Array.isArray(raw.enum)) {
      row.enumValues = raw.enum.map((v) => String(v)).join(', ')
    }
    if (typeof raw.minimum === 'number') row.minimum = String(raw.minimum)
    if (typeof raw.maximum === 'number') row.maximum = String(raw.maximum)

    if (type === 'array') {
      if (!isRecord(raw.items) || typeof raw.items.type !== 'string') return null
      const itemType = raw.items.type
      if (itemType !== 'string' && itemType !== 'number' && itemType !== 'integer' && itemType !== 'boolean') {
        return null
      }
      row.itemType = itemType
    } else if (type === 'object') {
      if (depth >= 2) return null
      const nested = objectSchemaToVisualFields(raw, depth + 1)
      if (!nested) return null
      row.children = nested
    }
    rows.push(row)
  }
  return schemasEqual(schema, visualFieldsToObjectSchema(rows)) ? rows : null
}

function schemasEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => schemasEqual(value, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const keys = Object.keys(left)
    return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && schemasEqual(left[key], right[key]))
  }
  return left === right
}

export function outcomeSchemaToVisualFields(
  schema: Record<string, unknown>,
  resultKind: AuthoringResultKind,
  allowedActions: readonly string[],
): VisualFieldRow[] | null {
  if (resultKind === 'research') return objectSchemaToVisualFields(schema)
  const payload = extractProposalPayloadSchema(schema)
  if (!payload || !schemasEqual(schema, buildManagedProposalSchema(payload, allowedActions))) return null
  return objectSchemaToVisualFields(payload)
}

export function areVisualFieldNamesValid(
  fields: readonly VisualFieldRow[],
  options?: { requireNonEmpty?: boolean },
): boolean {
  if (options?.requireNonEmpty && fields.length === 0) return false
  const names = fields.map((field) => field.name.trim())
  return names.every(Boolean) && new Set(names).size === names.length && fields.every((field) =>
    field.type !== 'object' || areVisualFieldNamesValid(field.children ?? []),
  )
}

export function updateProposalAllowedActions(
  schema: Record<string, unknown>,
  allowedActions: readonly string[],
): Record<string, unknown> {
  const path = ['properties', 'options', 'items', 'properties', 'actions', 'items', 'properties', 'type']
  function updateNode(node: Record<string, unknown>, depth: number): Record<string, unknown> {
    if (depth === path.length) {
      const next: Record<string, unknown> = { ...node, type: 'string' }
      delete next.const
      delete next.enum
      if (allowedActions.length === 1) next.const = allowedActions[0]
      else if (allowedActions.length > 1) next.enum = [...allowedActions]
      return next
    }
    const key = path[depth]
    const child = node[key]
    return isRecord(child) ? { ...node, [key]: updateNode(child, depth + 1) } : node
  }
  return updateNode(schema, 0)
}

export function visualFieldsToObjectSchema(fields: readonly VisualFieldRow[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []

  for (const field of fields) {
    const cleanName = field.name.trim()
    if (!cleanName) continue
    const node: Record<string, unknown> = { type: field.type }
    if (field.nullable) node.nullable = true
    if (field.description?.trim()) node.description = field.description.trim()

    if (field.type === 'string' && field.enumValues?.trim()) {
      const values = field.enumValues
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
      if (values.length > 0) node.enum = values
    }
    if (field.type === 'number' || field.type === 'integer') {
      if (field.minimum !== undefined && field.minimum.trim() !== '' && Number.isFinite(Number(field.minimum))) {
        node.minimum = Number(field.minimum)
      }
      if (field.maximum !== undefined && field.maximum.trim() !== '' && Number.isFinite(Number(field.maximum))) {
        node.maximum = Number(field.maximum)
      }
    }
    if (field.type === 'array') {
      node.items = { type: field.itemType ?? 'string' }
    } else if (field.type === 'object') {
      const childObj = visualFieldsToObjectSchema(field.children ?? [])
      node.properties = childObj.properties
      if (Array.isArray(childObj.required) && childObj.required.length > 0) {
        node.required = childObj.required
      }
      node.additionalProperties = false
    }

    properties[cleanName] = node
    if (field.required) required.push(cleanName)
  }

  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  }
}
