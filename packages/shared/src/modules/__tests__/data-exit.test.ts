import {
  collectDataExitDeclarations,
  dataExitBatchSchema,
  getDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
  type DataExitStrategy,
} from '../data-exit'

function strategy(id: string, entities: string[]): DataExitStrategy {
  return {
    id,
    entities,
    estimate: async () => ({ records: 0, exact: true }),
    export: async function* () {},
  }
}

describe('validateDataExitDeclaration', () => {
  it('accepts an empty declaration', () => {
    expect(validateDataExitDeclaration('customers', {})).toEqual({})
  })

  it('accepts strategies, exclusions and denied fields owned by the module', () => {
    const declaration = {
      strategies: [strategy('sales.documents', ['sales:sales_order'])],
      exclude: { 'sales:sales_cache': { reason: 'derived cache' } },
      denyFields: { 'sales:sales_order': ['internal_token'] },
      includeTenantSharedRowsInOrgScope: true,
    }
    expect(validateDataExitDeclaration('sales', declaration)).toMatchObject({
      includeTenantSharedRowsInOrgScope: true,
    })
  })

  it('rejects a strategy id that is not "<module>.<snake>"', () => {
    expect(() => validateDataExitDeclaration('sales', { strategies: [strategy('Sales-Docs', [])] })).toThrow(
      /strategy id/,
    )
  })

  it('rejects a strategy id prefixed with another module', () => {
    expect(() => validateDataExitDeclaration('sales', { strategies: [strategy('catalog.docs', [])] })).toThrow(
      /prefixed with its module id/,
    )
  })

  it('rejects a strategy that claims another module entity', () => {
    expect(() =>
      validateDataExitDeclaration('sales', { strategies: [strategy('sales.docs', ['catalog:catalog_product'])] }),
    ).toThrow(/owned by another module/)
  })

  it('rejects an entity claimed twice inside one module', () => {
    expect(() =>
      validateDataExitDeclaration('sales', {
        strategies: [strategy('sales.a', ['sales:sales_order']), strategy('sales.b', ['sales:sales_order'])],
      }),
    ).toThrow(/claimed by both/)
  })

  it('rejects an entity that is both excluded and claimed', () => {
    expect(() =>
      validateDataExitDeclaration('sales', {
        strategies: [strategy('sales.a', ['sales:sales_order'])],
        exclude: { 'sales:sales_order': { reason: 'x' } },
      }),
    ).toThrow(/both excluded and claimed/)
  })

  it('rejects excluding another module entity', () => {
    expect(() =>
      validateDataExitDeclaration('sales', { exclude: { 'catalog:catalog_product': { reason: 'x' } } }),
    ).toThrow(/cannot exclude/)
  })

  it('rejects a strategy without functions', () => {
    expect(() =>
      validateDataExitDeclaration('sales', { strategies: [{ id: 'sales.a', entities: [] }] }),
    ).toThrow(/Invalid declaration/)
  })
})

describe('collectDataExitDeclarations', () => {
  it('returns declarations tagged with their module id', () => {
    const result = collectDataExitDeclarations([
      { moduleId: 'sales', declaration: { strategies: [strategy('sales.docs', ['sales:sales_order'])] } },
      { moduleId: 'catalog', declaration: { exclude: { 'catalog:catalog_cache': { reason: 'cache' } } } },
    ])
    expect(result.map((entry) => entry.moduleId)).toEqual(['sales', 'catalog'])
  })

  it('rejects a module that is declared with invalid content', () => {
    expect(() =>
      collectDataExitDeclarations([{ moduleId: 'sales', declaration: { exclude: { bad: { reason: '' } } } }]),
    ).toThrow(/Invalid declaration/)
  })
})

describe('dataExitBatchSchema', () => {
  it('rejects a path that escapes the module folder', () => {
    expect(dataExitBatchSchema.safeParse({ file: '../x.jsonl', records: [], cursor: null }).success).toBe(false)
    expect(dataExitBatchSchema.safeParse({ file: '/abs.jsonl', records: [], cursor: null }).success).toBe(false)
  })

  it('accepts a relative jsonl path', () => {
    expect(dataExitBatchSchema.safeParse({ file: 'orders.jsonl', records: [{ id: 1 }], cursor: 1 }).success).toBe(true)
  })

  it('rejects more than 1000 records per batch', () => {
    const records = Array.from({ length: 1001 }, () => ({}))
    expect(dataExitBatchSchema.safeParse({ file: 'a.jsonl', records, cursor: null }).success).toBe(false)
  })
})

describe('getDataExitDeclarations', () => {
  it('collects only modules that ship a declaration', () => {
    const result = getDataExitDeclarations([
      { id: 'customers' },
      { id: 'sales', dataExit: { exclude: { 'sales:sales_cache': { reason: 'cache' } } } },
    ])
    expect(result).toEqual([{ moduleId: 'sales', exclude: { 'sales:sales_cache': { reason: 'cache' } } }])
  })

  it('throws when two modules claim the same strategy id', () => {
    expect(() =>
      getDataExitDeclarations([
        { id: 'sales', dataExit: { strategies: [strategy('sales.docs', [])] } },
        { id: 'sales', dataExit: { strategies: [strategy('sales.docs', [])] } },
      ]),
    ).toThrow(/Duplicate strategy id/)
  })
})

describe('gdprReturn declaration and allowlist projection', () => {
  it('validates gdprReturn entity allowlists and external object sources', () => {
    const declaration = validateDataExitDeclaration('sales', {
      gdprReturn: {
        entities: {
          'sales:sales_order': {
            allowFields: ['id', 'tenant_id', 'organization_id', 'order_number'],
            allowNestedPaths: {
              metadata: ['shipping.city', 'shipping.country'],
            },
          },
        },
        externalObjects: [
          {
            id: 'sales.invoice_pdfs',
            kind: 'attachment',
            enumerate: async () => [],
          },
        ],
      },
    })
    expect(declaration.gdprReturn?.entities?.['sales:sales_order']?.allowFields).toContain('order_number')
  })

  it('rejects cross-module gdprReturn entity or unprefixed external object source', () => {
    expect(() =>
      validateDataExitDeclaration('sales', {
        gdprReturn: {
          entities: { 'catalog:catalog_product': { allowFields: ['id'] } },
        },
      }),
    ).toThrow(/owned by another module/)

    expect(() =>
      validateDataExitDeclaration('sales', {
        gdprReturn: {
          externalObjects: [{ id: 'other.blobs', kind: 'blob', enumerate: async () => [] }],
        },
      }),
    ).toThrow(/prefixed with its module id/)
  })

  it('projects only allowlisted fields and nested leaf paths while omitting undeclared keys and opaque payloads', () => {
    const result = projectGdprReturnRecord(
      {
        id: 'ord-1',
        order_number: 'SO-100',
        password_hash: 'secret-hash',
        opaque_blob: { internalSecret: 'nope' },
        metadata: {
          shipping: { city: 'Warsaw', country: 'PL', internalNote: 'drop-me' },
          token: 'leaked-token',
        },
      },
      {
        allowFields: ['id', 'order_number', 'opaque_blob'],
        allowNestedPaths: {
          metadata: ['shipping.city', 'shipping.country'],
        },
      },
    )
    expect(result.projected).toEqual({
      id: 'ord-1',
      order_number: 'SO-100',
      metadata: {
        shipping: { city: 'Warsaw', country: 'PL' },
      },
    })
    expect(result.omittedFields).toEqual(['opaque_blob', 'password_hash'])
    expect(result.omittedNestedPaths).toEqual(['metadata.shipping.internalNote', 'metadata.token'])
  })
})
