import { z } from 'zod'
import { zodToJsonSchema } from '../generator'

describe('zodToJsonSchema property annotations', () => {
  it('keeps a property description next to its type', () => {
    const schema = z.object({ name: z.string().describe('Display name') })
    expect(zodToJsonSchema(schema)).toMatchObject({
      type: 'object',
      properties: { name: { type: 'string', description: 'Display name' } },
      required: ['name'],
    })
  })

  it('marks read-only properties from .readonly() and from meta, beside their nullable union', () => {
    const schema = z.object({
      viaWrapper: z.string().readonly().nullable().optional(),
      viaMeta: z.string().nullable().optional().meta({ readOnly: true, description: 'Computed on read' }),
      writable: z.string().optional(),
    })
    const properties = zodToJsonSchema(schema)?.properties as Record<string, Record<string, unknown>>
    expect(properties.viaWrapper).toEqual({ anyOf: [{ type: 'null' }, { type: 'string' }], readOnly: true })
    expect(properties.viaMeta).toEqual({
      anyOf: [{ type: 'null' }, { type: 'string' }], readOnly: true, description: 'Computed on read',
    })
    expect(properties.writable).toEqual({ type: 'string' })
  })

  it('annotates each property on its own copy of a shared schema', () => {
    const identifier = z.string().uuid()
    const schema = z.object({
      ownerId: identifier.describe('Owner'),
      authorId: identifier.describe('Author'),
      plainId: identifier,
    })
    const properties = zodToJsonSchema(schema)?.properties as Record<string, Record<string, unknown>>
    expect(properties.ownerId).toEqual({ type: 'string', format: 'uuid', description: 'Owner' })
    expect(properties.authorId).toEqual({ type: 'string', format: 'uuid', description: 'Author' })
    expect(properties.plainId).toEqual({ type: 'string', format: 'uuid' })
  })

  it('keeps the default wrapper and adds the description beside it', () => {
    const schema = z.object({ limit: z.number().default(10).describe('Page size') })
    const properties = zodToJsonSchema(schema)?.properties as Record<string, Record<string, unknown>>
    expect(properties.limit).toEqual({ allOf: [{ type: 'number' }], default: 10, description: 'Page size' })
  })

  it('references a recursive property instead of copying its unfinished schema', () => {
    const node = z.object({
      label: z.string(),
      get parent() {
        return node.optional().describe('Parent node')
      },
    })
    const root = zodToJsonSchema(node) as Record<string, unknown>
    const parent = (root.properties as Record<string, Record<string, unknown>>).parent
    expect(parent.description).toBe('Parent node')
    expect((parent.allOf as unknown[])[0]).toBe(root)
    expect(root.type).toBe('object')
    expect(root.properties).toHaveProperty('label', { type: 'string' })
  })
})
