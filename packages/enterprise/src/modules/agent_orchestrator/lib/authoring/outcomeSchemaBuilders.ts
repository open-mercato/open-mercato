function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function defaultResearchSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'Short summary of findings' },
    },
    required: ['summary'],
    additionalProperties: false,
  }
}

export function buildManagedProposalSchema(
  payloadSchema: Record<string, unknown>,
  allowedActions: readonly string[],
): Record<string, unknown> {
  const typeProperty: Record<string, unknown> =
    allowedActions.length === 1
      ? { type: 'string', const: allowedActions[0] }
      : allowedActions.length > 1
        ? { type: 'string', enum: [...allowedActions] }
        : { type: 'string' }

  const safePayload =
    isPlainRecord(payloadSchema) &&
    payloadSchema.type === 'object' &&
    isPlainRecord(payloadSchema.properties) &&
    Object.keys(payloadSchema.properties).length > 0
      ? payloadSchema
      : {
          type: 'object',
          properties: {
            note: { type: 'string', description: 'Action details' },
          },
          required: ['note'],
          additionalProperties: false,
        }

  return {
    type: 'object',
    properties: {
      rationale: { type: 'string' },
      options: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            label: { type: 'string' },
            rationale: { type: 'string' },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
            actions: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                properties: {
                  type: typeProperty,
                  payload: safePayload,
                  risk: { type: 'string', enum: ['low', 'medium', 'high'] },
                },
                required: ['type', 'payload'],
                additionalProperties: false,
              },
            },
          },
          required: ['actions'],
          additionalProperties: false,
        },
      },
    },
    required: ['options'],
    additionalProperties: false,
  }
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
    return isPlainRecord(child) ? { ...node, [key]: updateNode(child, depth + 1) } : node
  }
  return updateNode(schema, 0)
}
