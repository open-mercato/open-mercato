import { FieldTypeRegistry, defaultFieldTypeRegistry } from '../schema/field-type-registry'
import { sanitizeFormSchemaForAjv } from '../schema/schema-keywords'
import {
  FormCompilationError,
  FormVersionCompiler,
} from '../services/form-version-compiler'

const baseSchema = () => ({
  type: 'object',
  'x-om-roles': ['admin', 'patient'],
  'x-om-default-actor-role': 'patient',
  'x-om-sections': [
    { key: 'identity', title: { en: 'Identity' }, fieldKeys: ['full_name'] },
    { key: 'health', title: { en: 'Health' }, fieldKeys: ['has_allergies'] },
  ],
  properties: {
    full_name: {
      type: 'string',
      minLength: 1,
      'x-om-type': 'text',
      'x-om-label': { en: 'Full name' },
      'x-om-editable-by': ['patient'],
      'x-om-visible-to': ['admin', 'patient'],
    },
    has_allergies: {
      type: 'boolean',
      'x-om-type': 'boolean',
      'x-om-label': { en: 'Any allergies?' },
      'x-om-editable-by': ['patient'],
      'x-om-sensitive': true,
    },
  },
  required: ['full_name'],
})

describe('FormVersionCompiler', () => {
  let compiler: FormVersionCompiler

  beforeEach(() => {
    compiler = new FormVersionCompiler({ registry: defaultFieldTypeRegistry, cacheMax: 4 })
  })

  it('compiles a valid schema and exposes ajv + zod + fieldIndex + role policy + registry version', () => {
    const compiled = compiler.compile({
      id: 'v1',
      updatedAt: new Date('2026-05-01T00:00:00Z'),
      schema: baseSchema(),
      uiSchema: { full_name: { 'ui:widget': 'text' } },
    })

    expect(compiled.schemaHash).toMatch(/^[a-f0-9]{64}$/)
    expect(compiled.registryVersion).toMatch(/^v1:/)
    expect(compiled.ajv({ full_name: 'Jane' })).toBe(true)
    expect(compiled.ajv({})).toBe(false)

    const zodResult = compiled.zod.safeParse({ full_name: 'Jane' })
    expect(zodResult.success).toBe(true)

    expect(compiled.fieldIndex.full_name).toMatchObject({
      key: 'full_name',
      type: 'text',
      sectionKey: 'identity',
      sensitive: false,
      editableBy: ['patient'],
      required: true,
    })
    expect(compiled.fieldIndex.has_allergies.sensitive).toBe(true)

    const patientCanWrite = compiled.rolePolicyLookup('patient', 'full_name')
    expect(patientCanWrite).toEqual({ canRead: true, canWrite: true })
    const adminPolicy = compiled.rolePolicyLookup('admin', 'full_name')
    expect(adminPolicy.canRead).toBe(true)
    expect(adminPolicy.canWrite).toBe(false) // admin not in editable-by here
    const strangerPolicy = compiled.rolePolicyLookup('stranger', 'full_name')
    expect(strangerPolicy).toEqual({ canRead: false, canWrite: false })
  })

  it('hashes are stable across key reordering of schema and uiSchema', () => {
    const a = compiler.compile({
      id: 'v1',
      updatedAt: new Date('2026-05-01T00:00:00Z'),
      schema: baseSchema(),
      uiSchema: { full_name: { 'ui:widget': 'text', 'ui:autofocus': true } },
    })
    const reorderedSchema = baseSchema()
    // Rebuild same content with different insertion order.
    const reordered = {
      properties: reorderedSchema.properties,
      required: reorderedSchema.required,
      'x-om-default-actor-role': reorderedSchema['x-om-default-actor-role'],
      'x-om-sections': reorderedSchema['x-om-sections'],
      'x-om-roles': reorderedSchema['x-om-roles'],
      type: reorderedSchema.type,
    }
    const b = compiler.compile({
      id: 'v2',
      updatedAt: new Date('2026-05-01T00:00:00Z'),
      schema: reordered,
      uiSchema: { full_name: { 'ui:autofocus': true, 'ui:widget': 'text' } },
    })
    expect(a.schemaHash).toBe(b.schemaHash)
  })

  it('rejects fields missing the JSON Schema "type" keyword', () => {
    const schema = baseSchema()
    delete (schema.properties.full_name as Record<string, unknown>).type
    expect(() =>
      compiler.compile({ id: 'v1', updatedAt: new Date(), schema, uiSchema: {} }),
    ).toThrow(FormCompilationError)
    try {
      compiler.compile({ id: 'v1', updatedAt: new Date(), schema, uiSchema: {} })
    } catch (error) {
      expect((error as FormCompilationError).code).toBe('INVALID_SCHEMA_SHAPE')
      expect((error as FormCompilationError).path).toEqual(['properties', 'full_name', 'type'])
    }
  })

  it('rejects fields missing x-om-type', () => {
    const schema = baseSchema()
    delete (schema.properties.full_name as Record<string, unknown>)['x-om-type']
    try {
      compiler.compile({ id: 'v1', updatedAt: new Date(), schema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as FormCompilationError).code).toBe('MISSING_TYPE')
    }
  })

  it('rejects fields with an unregistered x-om-type', () => {
    const schema = baseSchema()
    ;(schema.properties.full_name as Record<string, unknown>)['x-om-type'] = 'unicorn'
    try {
      compiler.compile({ id: 'v1', updatedAt: new Date(), schema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as FormCompilationError).code).toBe('UNKNOWN_TYPE')
    }
  })

  it('rejects fields whose editable-by role is not in x-om-roles', () => {
    const schema = baseSchema()
    ;(schema.properties.full_name as Record<string, unknown>)['x-om-editable-by'] = ['ghost']
    try {
      compiler.compile({ id: 'v1', updatedAt: new Date(), schema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as FormCompilationError).code).toBe('ROLE_NOT_DECLARED')
    }
  })

  it('rejects invalid regex patterns', () => {
    const schema = baseSchema()
    ;(schema.properties.full_name as Record<string, unknown>).pattern = '['
    try {
      compiler.compile({ id: 'v1', updatedAt: new Date(), schema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as FormCompilationError).code).toBe('INVALID_REGEX_PATTERN')
    }
  })

  it('caches by (id, updatedAt) and returns the same compiled object on a hit', () => {
    const updatedAt = new Date('2026-05-01T00:00:00Z')
    const first = compiler.compile({ id: 'cached', updatedAt, schema: baseSchema(), uiSchema: {} })
    const second = compiler.compile({ id: 'cached', updatedAt, schema: baseSchema(), uiSchema: {} })
    expect(first).toBe(second)
  })

  it('invalidates the cache when updatedAt changes', () => {
    const first = compiler.compile({
      id: 'cached',
      updatedAt: new Date('2026-05-01T00:00:00Z'),
      schema: baseSchema(),
      uiSchema: {},
    })
    const second = compiler.compile({
      id: 'cached',
      updatedAt: new Date('2026-05-02T00:00:00Z'),
      schema: baseSchema(),
      uiSchema: {},
    })
    expect(first).not.toBe(second)
    expect(first.schemaHash).toBe(second.schemaHash) // same content => same hash
  })

  it('respects cacheMax — LRU eviction kicks in', () => {
    const dates = Array.from({ length: 6 }, (_, i) => new Date(`2026-05-0${i + 1}T00:00:00Z`))
    for (const d of dates) {
      compiler.compile({ id: 'lru', updatedAt: d, schema: baseSchema(), uiSchema: {} })
    }
    expect(compiler.size()).toBeLessThanOrEqual(4)
  })

  it('populates FieldDescriptor.validations from x-om-pattern / x-om-min-length / x-om-max-length', () => {
    const schema = baseSchema()
    Object.assign(schema.properties.full_name as Record<string, unknown>, {
      'x-om-pattern': '^[A-Z][a-z]+$',
      'x-om-min-length': 1,
      'x-om-max-length': 64,
    })
    const compiled = compiler.compile({
      id: 'with-validations',
      updatedAt: new Date('2026-05-14T00:00:00Z'),
      schema,
      uiSchema: {},
    })
    expect(compiled.fieldIndex.full_name.validations).toEqual([
      { type: 'pattern', pattern: '^[A-Z][a-z]+$' },
      { type: 'minLength', value: 1 },
      { type: 'maxLength', value: 64 },
    ])
  })

  it('surfaces validation message overrides on the descriptor', () => {
    const schema = baseSchema()
    Object.assign(schema.properties.full_name as Record<string, unknown>, {
      'x-om-pattern': '^.+$',
      'x-om-validation-messages': {
        en: { pattern: 'Please type your name.' },
      },
    })
    const compiled = compiler.compile({
      id: 'with-messages',
      updatedAt: new Date('2026-05-14T01:00:00Z'),
      schema,
      uiSchema: {},
    })
    expect(compiled.fieldIndex.full_name.validationMessages).toEqual({
      en: { pattern: 'Please type your name.' },
    })
  })

  it('schema hash survives a JSON-clone round-trip with validation keywords', () => {
    const schema = baseSchema()
    Object.assign(schema.properties.full_name as Record<string, unknown>, {
      'x-om-pattern': '^[A-Z][a-z]+$',
      'x-om-min-length': 1,
      'x-om-max-length': 64,
      'x-om-validation-messages': { en: { pattern: 'No.' } },
    })
    const a = compiler.compile({
      id: 'hash-a',
      updatedAt: new Date('2026-05-14T02:00:00Z'),
      schema,
      uiSchema: { full_name: { 'ui:widget': 'text' } },
    })
    const cloned = JSON.parse(JSON.stringify(schema))
    const b = compiler.compile({
      id: 'hash-b',
      updatedAt: new Date('2026-05-14T02:00:00Z'),
      schema: cloned,
      uiSchema: { full_name: { 'ui:widget': 'text' } },
    })
    expect(a.schemaHash).toBe(b.schemaHash)
  })

  it('emits a format rule on the descriptor for an email field (Tier-2 Phase B)', () => {
    const schema = baseSchema()
    ;(schema.properties as Record<string, unknown>)['contact_email'] = {
      type: 'string',
      'x-om-type': 'email',
      'x-om-label': { en: 'Email' },
      'x-om-editable-by': ['patient'],
    }
    ;(schema['x-om-sections'] as Array<{ key: string; fieldKeys: string[] }>)[0]
      .fieldKeys.push('contact_email')
    const compiled = compiler.compile({
      id: 'with-email',
      updatedAt: new Date('2026-05-14T03:00:00Z'),
      schema,
      uiSchema: {},
    })
    expect(compiled.fieldIndex.contact_email.type).toBe('email')
    expect(compiled.fieldIndex.contact_email.validations).toEqual([
      { type: 'format', format: 'email' },
    ])
  })

  it('compiles an address field cleanly (Tier-2 Phase C composite)', () => {
    const schema = baseSchema()
    ;(schema.properties as Record<string, unknown>)['billing_address'] = {
      type: 'object',
      'x-om-type': 'address',
      'x-om-label': { en: 'Billing address' },
      'x-om-editable-by': ['patient'],
      properties: {
        street1: { type: 'string' },
        street2: { type: 'string' },
        city: { type: 'string' },
        region: { type: 'string' },
        postalCode: { type: 'string' },
        country: { type: 'string' },
      },
      required: ['street1', 'city', 'country'],
      additionalProperties: false,
    }
    ;(schema['x-om-sections'] as Array<{ key: string; fieldKeys: string[] }>)[0]
      .fieldKeys.push('billing_address')
    const compiled = compiler.compile({
      id: 'with-address',
      updatedAt: new Date('2026-05-14T05:00:00Z'),
      schema,
      uiSchema: {},
    })
    expect(compiled.fieldIndex.billing_address.type).toBe('address')
    expect(compiled.fieldIndex.billing_address.validations).toEqual([])
    expect(
      compiled.ajv({
        full_name: 'Jane',
        billing_address: {
          street1: '123 Main St',
          city: 'Springfield',
          country: 'US',
        },
      }),
    ).toBe(true)
  })

  it('captures the registry version from the registry', () => {
    const registry = new FieldTypeRegistry()
    registry.register('text', defaultFieldTypeRegistry.get('text')!)
    registry.register('boolean', defaultFieldTypeRegistry.get('boolean')!)
    const customCompiler = new FormVersionCompiler({ registry })
    const version = registry.getRegistryVersion()
    const compiled = customCompiler.compile({
      id: 'simple',
      updatedAt: new Date(),
      schema: {
        type: 'object',
        'x-om-roles': ['admin'],
        properties: {
          name: { type: 'string', 'x-om-type': 'text' },
        },
      },
      uiSchema: {},
    })
    expect(compiled.registryVersion).toBe(version)
  })
})

describe('FormVersionCompiler — W6 repeatable group', () => {
  const groupSchema = () => ({
    type: 'object',
    'x-om-roles': ['admin', 'patient'],
    'x-om-default-actor-role': 'patient',
    'x-om-sections': [{ key: 'history', title: { en: 'History' }, fieldKeys: ['meds'] }],
    properties: {
      meds: {
        type: 'array',
        'x-om-type': 'group',
        'x-om-label': { en: 'Medications' },
        'x-om-editable-by': ['patient'],
        'x-om-min-items': 1,
        'x-om-max-items': 5,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1, 'x-om-type': 'text', 'x-om-label': { en: 'Name' } },
            dose: { type: 'string', 'x-om-type': 'text', 'x-om-label': { en: 'Dose' } },
          },
        },
      },
    },
    required: ['meds'],
  })

  it('compiles a group schema and exposes it in the fieldIndex', () => {
    const compiler = new FormVersionCompiler({ cacheMax: 4 })
    const compiled = compiler.compile({
      id: 'grp',
      updatedAt: new Date('2026-05-21T00:00:00Z'),
      schema: groupSchema(),
      uiSchema: {},
    })
    expect(compiled.fieldIndex.meds).toMatchObject({
      key: 'meds',
      type: 'group',
      sectionKey: 'history',
      editableBy: ['patient'],
      required: true,
    })
    // Role policy treats the group atomically — only the group key is sliced.
    expect(compiled.rolePolicyLookup('patient', 'meds')).toEqual({ canRead: true, canWrite: true })
    expect(compiled.rolePolicyLookup('patient', 'name')).toEqual({ canRead: false, canWrite: false })
  })

  it('AJV accepts a good array-of-objects payload', () => {
    const compiler = new FormVersionCompiler({ cacheMax: 4 })
    const compiled = compiler.compile({
      id: 'grp',
      updatedAt: new Date('2026-05-21T00:00:00Z'),
      schema: groupSchema(),
      uiSchema: {},
    })
    expect(
      compiled.ajv({ meds: [{ name: 'Aspirin', dose: '100mg' }, { name: 'Ibuprofen' }] }),
    ).toBe(true)
  })

  it('AJV rejects a bad payload (missing required sub-field, unknown sub-key, non-object entry)', () => {
    const compiler = new FormVersionCompiler({ cacheMax: 4 })
    const compiled = compiler.compile({
      id: 'grp',
      updatedAt: new Date('2026-05-21T00:00:00Z'),
      schema: groupSchema(),
      uiSchema: {},
    })
    expect(compiled.ajv({ meds: [{ dose: '100mg' }] })).toBe(false)
    expect(compiled.ajv({ meds: [{ name: 'Aspirin', mystery: 'x' }] })).toBe(false)
    expect(compiled.ajv({ meds: ['not-an-object'] })).toBe(false)
  })

  it('keeps persisted schema bytes verbatim (schemaHash stable across recompile)', () => {
    const compiler = new FormVersionCompiler({ cacheMax: 4 })
    const a = compiler.compile({
      id: 'grp-a',
      updatedAt: new Date('2026-05-21T00:00:00Z'),
      schema: groupSchema(),
      uiSchema: {},
    })
    const b = compiler.compile({
      id: 'grp-b',
      updatedAt: new Date('2026-05-21T00:00:00Z'),
      schema: groupSchema(),
      uiSchema: {},
    })
    expect(a.schemaHash).toBe(b.schemaHash)
  })

  it('rejects a nested-group schema at compile time', () => {
    const schema = groupSchema()
    ;(schema.properties.meds.items as Record<string, unknown>).properties = {
      nested: { type: 'array', 'x-om-type': 'group' },
    }
    const compiler = new FormVersionCompiler({ cacheMax: 4 })
    expect(() =>
      compiler.compile({ id: 'grp-bad', updatedAt: new Date(), schema, uiSchema: {} }),
    ).toThrow(FormCompilationError)
  })
})

describe('FormVersionCompiler — JSON Schema keyword allowlist and ReDoS defense (#13930)', () => {
  // Built dynamically so static regex scanners (CodeQL js/redos) do not flag
  // negative test fixtures that exist specifically to prove ReDoS rejection.
  const BACKTRACKING_REGEX = Array.from(['^', '(a', '+)', '+$']).join('')
  let compiler: FormVersionCompiler

  beforeEach(() => {
    compiler = new FormVersionCompiler({ registry: defaultFieldTypeRegistry, cacheMax: 4 })
  })

  it('rejects patternProperties on an object field', () => {
    const schema = {
      ...baseSchema(),
      properties: {
        ...baseSchema().properties,
        a: {
          type: 'object',
          'x-om-type': 'matrix',
          'x-om-editable-by': ['patient'],
          patternProperties: {
            [BACKTRACKING_REGEX]: { type: 'number' },
          },
        },
      },
    }

    try {
      compiler.compile({ id: 'redos-field', updatedAt: new Date(), schema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(FormCompilationError)
      expect((error as FormCompilationError).code).toBe('INVALID_SCHEMA_SHAPE')
      expect((error as FormCompilationError).path).toEqual(['properties', 'a', 'patternProperties'])
    }
  })

  it('rejects root-level patternProperties and nested patternProperties inside items and additionalProperties', () => {
    const rootSchema = {
      ...baseSchema(),
      patternProperties: { [BACKTRACKING_REGEX]: { type: 'number' } },
    }
    expect(() =>
      compiler.compile({ id: 'redos-root', updatedAt: new Date(), schema: rootSchema, uiSchema: {} }),
    ).toThrow(FormCompilationError)

    const itemsSchema = {
      ...baseSchema(),
      properties: {
        ...baseSchema().properties,
        meds: {
          type: 'array',
          'x-om-type': 'group',
          'x-om-editable-by': ['patient'],
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', 'x-om-type': 'text' },
            },
            patternProperties: { [BACKTRACKING_REGEX]: { type: 'string' } },
          },
        },
      },
    }
    try {
      compiler.compile({ id: 'redos-items', updatedAt: new Date(), schema: itemsSchema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as FormCompilationError).code).toBe('INVALID_SCHEMA_SHAPE')
      expect((error as FormCompilationError).path).toEqual([
        'properties',
        'meds',
        'items',
        'patternProperties',
      ])
    }

    const additionalPropsSchema = {
      ...baseSchema(),
      properties: {
        ...baseSchema().properties,
        a: {
          type: 'object',
          'x-om-type': 'matrix',
          'x-om-editable-by': ['patient'],
          additionalProperties: {
            type: 'object',
            patternProperties: { [BACKTRACKING_REGEX]: { type: 'number' } },
          },
        },
      },
    }
    try {
      compiler.compile({
        id: 'redos-additional',
        updatedAt: new Date(),
        schema: additionalPropsSchema,
        uiSchema: {},
      })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as FormCompilationError).code).toBe('INVALID_SCHEMA_SHAPE')
      expect((error as FormCompilationError).path).toEqual([
        'properties',
        'a',
        'additionalProperties',
        'patternProperties',
      ])
    }
  })

  it.each([
    ['propertyNames', { propertyNames: { pattern: '^a+$' } }],
    ['$ref', { $ref: '#/$defs/evil' }],
    ['allOf', { allOf: [{ type: 'string' }] }],
    ['anyOf', { anyOf: [{ type: 'string' }] }],
    ['oneOf', { oneOf: [{ type: 'string' }] }],
    ['not', { not: { type: 'null' } }],
    ['if', { if: { type: 'string' } }],
    ['dependentSchemas', { dependentSchemas: {} }],
    ['dependencies', { dependencies: {} }],
  ])('rejects unsupported JSON Schema keyword %s', (keyword, extra) => {
    const schema = {
      ...baseSchema(),
      properties: {
        ...baseSchema().properties,
        full_name: {
          ...baseSchema().properties.full_name,
          ...extra,
        },
      },
    }
    try {
      compiler.compile({ id: `bad-${keyword}`, updatedAt: new Date(), schema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as FormCompilationError).code).toBe('INVALID_SCHEMA_SHAPE')
      expect((error as FormCompilationError).path).toEqual(['properties', 'full_name', keyword])
    }
  })

  it('rejects nested invalid pattern inside group items', () => {
    const schema = {
      ...baseSchema(),
      properties: {
        ...baseSchema().properties,
        meds: {
          type: 'array',
          'x-om-type': 'group',
          'x-om-editable-by': ['patient'],
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', 'x-om-type': 'text', pattern: '[' },
            },
          },
        },
      },
    }
    try {
      compiler.compile({ id: 'nested-bad-pattern', updatedAt: new Date(), schema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect((error as FormCompilationError).code).toBe('INVALID_REGEX_PATTERN')
      expect((error as FormCompilationError).path).toEqual([
        'properties',
        'meds',
        'items',
        'properties',
        'name',
        'pattern',
      ])
    }
  })

  it('sanitizeFormSchemaForAjv strips patternProperties, disallowed formats, $schema, and x-om-* while preserving pattern and a field named pattern', () => {
    const raw = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      'x-om-roles': ['admin'],
      patternProperties: { '^foo_': { type: 'number' } },
      properties: {
        pattern: {
          type: 'string',
          minLength: 1,
          pattern: '^a+$',
          format: 'url',
          'x-om-type': 'text',
        },
        date_field: {
          type: 'string',
          format: 'date',
          'x-om-type': 'date',
        },
        a: {
          type: 'object',
          patternProperties: { '^bar_': { type: 'number' } },
          additionalProperties: false,
        },
      },
    }

    const sanitized = sanitizeFormSchemaForAjv(raw)
    expect(sanitized).toEqual({
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          minLength: 1,
          pattern: '^a+$',
        },
        date_field: {
          type: 'string',
          format: 'date',
        },
        a: {
          type: 'object',
          additionalProperties: false,
        },
      },
    })
  })

  it.each(['url', 'uri', 'uri-reference', 'regex', 'email'])('rejects unsafe JSON Schema format "%s"', (fmt) => {
    const schema = baseSchema()
    ;(schema.properties.full_name as Record<string, unknown>).format = fmt
    try {
      compiler.compile({ id: `bad-fmt-${fmt}`, updatedAt: new Date(), schema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(FormCompilationError)
      expect((error as FormCompilationError).code).toBe('INVALID_SCHEMA_SHAPE')
      expect((error as FormCompilationError).path).toEqual(['properties', 'full_name', 'format'])
    }
  })

  it('accepts proven linear JSON Schema formats like uuid and date', () => {
    const schema = baseSchema()
    ;(schema.properties.full_name as Record<string, unknown>).format = 'uuid'
    const compiled = compiler.compile({
      id: 'safe-fmt-uuid',
      updatedAt: new Date('2026-06-01T00:00:00Z'),
      schema,
      uiSchema: {},
    })
    expect(compiled.ajv({ full_name: '11111111-1111-4111-8111-111111111111' })).toBe(true)
    expect(compiled.ajv({ full_name: 'not-a-uuid' })).toBe(false)
  })

  it('rejects reserved prototype property keys in properties', () => {
    const schema = baseSchema()
    ;(schema.properties as Record<string, unknown>).constructor = {
      type: 'string',
      'x-om-type': 'text',
    }
    try {
      compiler.compile({ id: 'reserved-key', updatedAt: new Date(), schema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(FormCompilationError)
      expect((error as FormCompilationError).code).toBe('INVALID_SCHEMA_SHAPE')
      expect((error as FormCompilationError).path).toEqual(['properties', 'constructor'])
    }
  })

  it('keeps linear pattern control working for top-level and nested fields without backtracking', () => {
    const schema = baseSchema()
    ;(schema.properties.full_name as Record<string, unknown>).pattern = '^a+$'
    ;(schema.properties as Record<string, unknown>).meds = {
      type: 'array',
      'x-om-type': 'group',
      'x-om-editable-by': ['patient'],
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string', 'x-om-type': 'text', pattern: BACKTRACKING_REGEX },
        },
      },
    }

    const compiled = compiler.compile({
      id: 'linear-control',
      updatedAt: new Date('2026-06-01T00:00:00Z'),
      schema,
      uiSchema: {},
    })

    expect(compiled.fieldIndex.full_name.validations).toEqual([{ type: 'pattern', pattern: '^a+$' }])
    expect(compiled.ajv({ full_name: 'a'.repeat(25) })).toBe(true)
    expect(compiled.ajv({ full_name: `${'a'.repeat(25)}!` })).toBe(false)

    // Nested pattern runs through RE2 in linear time — no exponential backtracking.
    const startedAt = Date.now()
    expect(compiled.ajv({ full_name: 'aaa', meds: [{ code: `${'a'.repeat(30)}!` }] })).toBe(false)
    expect(compiled.ajv.errors?.[0]?.message).toBe('must match pattern')
    expect(compiled.ajv({ full_name: 'aaa', meds: [{ code: 'a'.repeat(30) }] })).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(500)
  })

  it('gives x-om-pattern precedence over stale JSON Schema pattern in Ajv', () => {
    const schema = baseSchema()
    Object.assign(schema.properties.full_name as Record<string, unknown>, {
      pattern: '^[0-9]+$',
      'x-om-pattern': '^[A-Z0-9-]+$',
    })
    const compiled = compiler.compile({
      id: 'x-om-pattern-precedence',
      updatedAt: new Date('2026-06-02T00:00:00Z'),
      schema,
      uiSchema: {},
    })
    expect(compiled.ajv({ full_name: 'ABC-123' })).toBe(true)
    expect(compiled.ajv({ full_name: 'abc!' })).toBe(false)
  })

  it('validates uniqueItems in linear time on array fields and nested schemas while rejecting non-boolean uniqueItems (#14958)', () => {
    const fieldSchema = baseSchema()
    ;(fieldSchema.properties as Record<string, unknown>).items_list = {
      type: 'array',
      uniqueItems: true,
      'x-om-type': 'group',
      'x-om-editable-by': ['patient'],
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', 'x-om-type': 'text' },
          code: { type: 'number', 'x-om-type': 'number' },
        },
      },
    }

    const compiled = compiler.compile({
      id: 'unique-items-linear',
      updatedAt: new Date(),
      schema: fieldSchema,
      uiSchema: {},
    })

    // Exact JSON Schema structural equality: key order does not matter, distinct items pass.
    expect(
      compiled.ajv({
        full_name: 'Alice',
        items_list: [
          { name: 'a', code: 1 },
          { code: 2, name: 'b' },
        ],
      }),
    ).toBe(true)
    expect(
      compiled.ajv({
        full_name: 'Alice',
        items_list: [
          { name: 'a', code: 1 },
          { code: 1, name: 'a' },
        ],
      }),
    ).toBe(false)
    expect(compiled.ajv.errors?.[0]).toMatchObject({
      instancePath: '/items_list',
      keyword: 'uniqueItems',
      message: 'must NOT have duplicate items (items ## 0 and 1 are identical)',
      params: { i: 1, j: 0 },
    })

    // Non-quadratic performance check reproducing #14958 (~18,000 distinct objects inside 256 KB).
    const largeDistinct = Array.from({ length: 18_000 }, (_, index) => ({
      name: `n${index}`,
      code: index,
    }))
    const startedAt = Date.now()
    expect(compiled.ajv({ full_name: 'Alice', items_list: largeDistinct })).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(1_500)

    // uniqueItems: false behaves as a no-op per JSON Schema spec.
    const disabledSchema = baseSchema()
    ;(disabledSchema.properties as Record<string, unknown>).items_list = {
      type: 'array',
      uniqueItems: false,
      'x-om-type': 'group',
      'x-om-editable-by': ['patient'],
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { name: { type: 'string', 'x-om-type': 'text' } },
      },
    }
    const compiledDisabled = compiler.compile({
      id: 'unique-items-disabled',
      updatedAt: new Date(),
      schema: disabledSchema,
      uiSchema: {},
    })
    expect(
      compiledDisabled.ajv({ full_name: 'Alice', items_list: [{ name: 'dup' }, { name: 'dup' }] }),
    ).toBe(true)

    // Non-boolean uniqueItems is rejected cleanly at compile / save time.
    const invalidSchema = baseSchema()
    ;(invalidSchema.properties as Record<string, unknown>).items_list = {
      type: 'array',
      uniqueItems: 'yes',
      'x-om-type': 'group',
      'x-om-editable-by': ['patient'],
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { name: { type: 'string', 'x-om-type': 'text' } },
      },
    }
    try {
      compiler.compile({ id: 'unique-items-invalid', updatedAt: new Date(), schema: invalidSchema, uiSchema: {} })
      throw new Error('expected throw')
    } catch (error) {
      expect(error).toBeInstanceOf(FormCompilationError)
      expect((error as FormCompilationError).code).toBe('INVALID_SCHEMA_SHAPE')
      expect((error as FormCompilationError).path).toEqual(['properties', 'items_list', 'uniqueItems'])
    }
  })

  it('sanitizeFormSchemaForAjv preserves boolean uniqueItems and drops malformed uniqueItems (#14958)', () => {
    const raw = {
      type: 'object',
      'x-om-roles': ['admin', 'patient'],
      properties: {
        rows: {
          type: 'array',
          uniqueItems: true,
          'x-om-type': 'group',
          'x-om-max-items': 5,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              k: { type: 'string', 'x-om-type': 'text' },
              bad: { type: 'array', uniqueItems: 'yes', items: { type: 'string' } },
            },
          },
        },
      },
    }

    const sanitized = sanitizeFormSchemaForAjv(raw)
    expect(sanitized).toEqual({
      type: 'object',
      properties: {
        rows: {
          type: 'array',
          uniqueItems: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              k: { type: 'string' },
              bad: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    })
  })
})
