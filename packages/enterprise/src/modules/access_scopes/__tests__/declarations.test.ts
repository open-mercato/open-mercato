/** @jest-environment node */

import { afterEach, describe, expect, test } from '@jest/globals'
import fs from 'node:fs'
import path from 'node:path'
import {
  defineAccessScopes,
  defineCommandBinding,
  defineDimension,
  defineFieldBinding,
  defineParentBinding,
  defineRelationshipBinding,
  defineRestrictionBinding,
  defineRoute,
  type AccessScopeDeclarationEntry,
  type AccessScopeDeclarations,
} from '../lib/declarations'
import { BOOTSTRAP_REGISTRATIONS_FAILED_KEY } from '@open-mercato/shared/lib/bootstrap/bootstrapRegistrations'
import { validateAccessScopeDeclarations, type AccessScopeMetadataContext } from '../lib/validation'
import {
  accessScopeRegistryDenialFor,
  assertAccessScopeDeclarationsAgainstMetadata,
  getAccessScopeEntityBindings,
  getAccessScopeRegistry,
  registerAccessScopeDeclarationEntries,
  registeredEntityColumns,
  resetAccessScopeRegistryForTests,
} from '../lib/registry'
import { compareCodeUnits } from '../lib/resolution'
import { accessScopes } from '../data/access-scopes'
import { accessScopes as fixtureAccessScopes } from '../../access_scope_fixtures/data/access-scopes'
import { generatorPlugins, validateAccessScopeDeclarationSources } from '../generators'

const supplier = defineDimension({
  code: 'supplier',
  labelKey: 'access_scopes.dimension.supplier',
  valueSource: { kind: 'entity', entityId: 'example:supplier', labelField: 'name' },
  multiValue: true,
})

function entry(declarations: AccessScopeDeclarations, moduleId = 'example'): AccessScopeDeclarationEntry {
  return { moduleId, declarations }
}

const metadata: AccessScopeMetadataContext = (() => {
  const columns: Record<string, string[]> = {
    'example:supplier': ['id', 'name'],
    'example:product': ['id', 'organization_id', 'region'],
    'example:product_supplier': ['id', 'product_id', 'supplier_id'],
    'example:deal': ['id', 'organization_id', 'owner_user_id', 'assignee_user_id', 'team_id', 'stage_id', 'pipeline_id', 'margin_amount', 'grand_total_net'],
    'example:stage': ['id', 'pipeline_id'],
    'example:deal_note': ['id', 'deal_id'],
  }
  return {
    hasEntity: (entityId) => entityId in columns,
    columnsOf: (entityId) => (columns[entityId] ? new Set(columns[entityId]) : null),
    hasExtension: (base, extension) => base === 'example:product' && extension === 'example:product_supplier',
  }
})()

const validDeclarations = defineAccessScopes({
  dimensions: [supplier],
  bindings: [
    defineRestrictionBinding({
      entityId: 'example:product',
      dimension: 'supplier',
      via: { extensionEntityId: 'example:product_supplier', field: 'supplier_id', joinOn: 'product_id' },
    }),
    defineRelationshipBinding({
      entityId: 'example:deal',
      owner: ['owner_user_id'],
      assignee: ['assignee_user_id'],
      team: { kind: 'record_team', column: 'team_id' },
      hierarchy: true,
      sharing: true,
      broadGrant: { read: 'example.deals.view_all' },
      recordFeatures: { read: 'example.deals.view', write: 'example.deals.manage' },
    }),
    defineParentBinding({ entityId: 'example:deal_note', parent: { entityId: 'example:deal', column: 'deal_id' } }),
    defineFieldBinding({
      entityId: 'example:deal',
      fields: ['margin_amount', 'cf:secret'],
      derived: { margin_percent: { derivedFrom: ['margin_amount', 'grand_total_net'] } },
    }),
  ],
  routes: [defineRoute({ entityId: 'example:deal', path: '/api/example/deals/[id]', idParam: 'id' })],
  commands: [defineCommandBinding({ entityId: 'example:deal', commandIds: ['example.deals.update'] })],
})

function codes(declarations: AccessScopeDeclarations, context: AccessScopeMetadataContext | undefined = metadata): string[] {
  return validateAccessScopeDeclarations([entry(declarations)], context).map((issue) => issue.code)
}

describe('access scope declaration helpers', () => {
  test('apply defaults for nullPolicy and mode', () => {
    const restriction = defineRestrictionBinding({ entityId: 'example:product', dimension: 'supplier', column: 'region' })
    expect(restriction).toMatchObject({ kind: 'restriction', nullPolicy: 'deny' })
    expect(defineRelationshipBinding({ entityId: 'example:deal', owner: ['owner_user_id'] }).mode).toBe('required')
  })

  test('a valid declaration set produces no issues', () => {
    expect(codes(validDeclarations)).toEqual([])
  })

  test('the shipped reference declarations and the test fixture declarations are structurally valid', () => {
    expect(validateAccessScopeDeclarations([
      entry(accessScopes, 'access_scopes'),
      entry(fixtureAccessScopes, 'access_scope_fixtures'),
    ])).toEqual([])
  })

  test('the runtime column check accepts the foreign key column of a relation property', () => {
    const columns = registeredEntityColumns(['id', 'deal', 'author_user_id'])
    expect(columns.has('deal_id')).toBe(true)
    expect(columns.has('author_user_id')).toBe(true)
    expect(columns.has('author_user_id_id')).toBe(false)
    expect(columns.has('owner_id')).toBe(false)
  })

  test('the reference bindings restrict deals by sales pipeline and pass the decision to deal children', () => {
    const bindings = accessScopes.bindings ?? []
    expect(bindings.filter((binding) => binding.kind === 'restriction')).toEqual([
      expect.objectContaining({
        entityId: 'customers:customer_deal',
        dimension: 'sales_pipeline',
        column: 'pipeline_id',
        nullPolicy: 'deny',
        derive: [{ input: 'pipeline_stage_id', lookup: { entityId: 'customers:customer_pipeline_stage', column: 'pipeline_id' } }],
      }),
    ])
    expect(bindings.filter((binding) => binding.kind === 'relationship')).toEqual([
      expect.objectContaining({
        entityId: 'customers:customer_deal',
        owner: ['owner_user_id'],
        team: { kind: 'owner_team' },
        hierarchy: true,
        sharing: true,
        broadGrant: { read: 'customers.deals.view_all', write: 'customers.deals.modify_all' },
        mode: 'required',
      }),
    ])
    expect(bindings.filter((binding) => binding.kind === 'parent').map((binding) => binding.entityId).sort(compareCodeUnits)).toEqual([
      'customers:customer_activity',
      'customers:customer_comment',
      'customers:customer_deal_line_item',
      'customers:customer_interaction',
    ])
    expect(accessScopes.commands?.flatMap((command) => command.commandIds)).toEqual(
      expect.arrayContaining(['customers.deals.update', 'customers.deals.delete', 'customers.comments.create', 'customers.deal_line_items.create']),
    )
    expect(accessScopes.routes?.map((route) => route.path)).toContain('/api/customers/deals/[id]')
  })
})

describe('access scope declaration validation', () => {
  test('unknown entity', () => {
    expect(codes({ bindings: [defineFieldBinding({ entityId: 'example:missing', readFeature: 'example.missing.view', fields: ['x'] })] })).toEqual(['unknown_entity'])
  })

  test('missing column', () => {
    expect(codes({ dimensions: [supplier], bindings: [defineRestrictionBinding({ entityId: 'example:product', dimension: 'supplier', column: 'supplier_id' })] }))
      .toEqual(['missing_column'])
    expect(codes({ bindings: [defineRelationshipBinding({ entityId: 'example:deal', owner: ['created_by'] })] })).toEqual(['missing_column'])
  })

  test('undeclared via', () => {
    expect(codes({
      dimensions: [supplier],
      bindings: [defineRestrictionBinding({
        entityId: 'example:deal',
        dimension: 'supplier',
        via: { extensionEntityId: 'example:product_supplier', field: 'supplier_id', joinOn: 'product_id' },
      })],
    })).toEqual(['undeclared_via'])
  })

  test('computed field without derivedFrom', () => {
    expect(codes({ bindings: [defineFieldBinding({ entityId: 'example:deal', readFeature: 'example.deals.view', fields: ['margin_amount'], derived: { margin_percent: { derivedFrom: [] } } })] }))
      .toEqual(['missing_derived_from'])
  })

  test('parent cycle', () => {
    const result = validateAccessScopeDeclarations([entry({
      bindings: [
        defineParentBinding({ entityId: 'example:deal_note', parent: { entityId: 'example:deal', column: 'deal_id' } }),
        defineParentBinding({ entityId: 'example:deal', parent: { entityId: 'example:deal_note', column: 'id' } }),
      ],
    })])
    expect(result.map((issue) => issue.code)).toEqual(['parent_cycle'])
    expect(result[0].message).toContain('->')
  })

  test('self-parent is a cycle', () => {
    expect(codes({ bindings: [defineParentBinding({ entityId: 'example:deal', parent: { entityId: 'example:deal', column: 'id' } })] }, undefined))
      .toEqual(['parent_cycle'])
  })

  test('undeclared dimension and ambiguous restriction target', () => {
    expect(codes({ bindings: [defineRestrictionBinding({ entityId: 'example:product', dimension: 'region', column: 'region' })] }, undefined))
      .toEqual(['unknown_dimension'])
    expect(codes({
      dimensions: [supplier],
      bindings: [defineRestrictionBinding({ entityId: 'example:product', dimension: 'supplier' })],
    }, undefined)).toEqual(['invalid_restriction_target'])
  })

  test('duplicate and reserved dimension codes', () => {
    const result = validateAccessScopeDeclarations([
      entry({ dimensions: [supplier] }, 'first'),
      entry({ dimensions: [supplier, { ...supplier, code: 'custom.region' }] }, 'second'),
    ])
    expect(result.map((issue) => issue.code).sort()).toEqual(['duplicate_dimension', 'invalid_dimension_code'])
  })

  test('duplicate relationship binding across modules', () => {
    const binding = defineRelationshipBinding({ entityId: 'example:deal', owner: ['owner_user_id'] })
    const result = validateAccessScopeDeclarations([entry({ bindings: [binding] }, 'first'), entry({ bindings: [binding] }, 'second')])
    expect(result.map((issue) => issue.code)).toEqual(['duplicate_binding'])
  })

  test('relationship binding shape', () => {
    const relationshipCodes = (binding: Parameters<typeof defineRelationshipBinding>[0]) => codes({ bindings: [defineRelationshipBinding(binding)] })
    expect(relationshipCodes({ entityId: 'example:deal' })).toEqual(['invalid_relationship'])
    expect(relationshipCodes({ entityId: 'example:deal', team: { kind: 'owner_team' } })).toEqual(['invalid_relationship', 'invalid_relationship'])
    const recordFeatures = { read: 'example.deals.view', write: 'example.deals.manage' }
    expect(relationshipCodes({ entityId: 'example:deal', team: { kind: 'assignments' }, recordFeatures })).toEqual([])
    expect(relationshipCodes({ entityId: 'example:deal', team: { kind: 'assignments' } })).toEqual(['invalid_relationship'])
    expect(relationshipCodes({ entityId: 'example:deal', owner: ['owner_user_id'], sharing: true })).toEqual(['invalid_relationship'])
    expect(relationshipCodes({ entityId: 'example:deal', owner: ['owner_user_id'], sharing: true, recordFeatures })).toEqual([])
    expect(relationshipCodes({ entityId: 'example:deal', owner: ['owner_user_id'], broadGrant: { read: '' } })).toEqual(['invalid_relationship'])
    expect(codes({ bindings: [{ ...defineRelationshipBinding({ entityId: 'example:deal', owner: ['owner_user_id'] }), mode: 'advisory' as 'required' }] }))
      .toEqual(['invalid_relationship'])
    expect(codes({ bindings: [{ ...defineRelationshipBinding({ entityId: 'example:deal', owner: ['owner_user_id'] }), team: { kind: 'department' } as unknown as { kind: 'assignments' } }] }))
      .toEqual(['invalid_relationship'])
  })

  test('a broad grant needs the organization column so it stays per company', () => {
    const withoutOrganization: AccessScopeMetadataContext = {
      ...metadata,
      columnsOf: (entityId) => (entityId === 'example:deal' ? new Set(['id', 'owner_user_id']) : metadata.columnsOf(entityId)),
    }
    expect(codes({ bindings: [defineRelationshipBinding({ entityId: 'example:deal', owner: ['owner_user_id'], broadGrant: { read: 'example.deals.view_all' } })] }, withoutOrganization))
      .toEqual(['missing_column'])
    expect(codes({ bindings: [defineRelationshipBinding({ entityId: 'example:deal', owner: ['owner_user_id'] })] }, withoutOrganization)).toEqual([])
  })

  test('restriction derivations', () => {
    const pipeline = defineDimension({ code: 'pipeline', labelKey: 'x', valueSource: { kind: 'static', values: [] } })
    const derive = (binding: Partial<Parameters<typeof defineRestrictionBinding>[0]>) => codes({
      dimensions: [pipeline],
      bindings: [defineRestrictionBinding({ entityId: 'example:deal', dimension: 'pipeline', column: 'pipeline_id', ...binding })],
    })
    expect(derive({ derive: [{ input: 'stage_id', lookup: { entityId: 'example:stage', column: 'pipeline_id' } }] })).toEqual([])
    expect(derive({ derive: [] })).toEqual(['invalid_derivation'])
    expect(derive({ derive: [{ input: 'pipeline_id', lookup: { entityId: 'example:stage', column: 'pipeline_id' } }] })).toEqual(['invalid_derivation'])
    expect(derive({ derive: [{ input: 'stage_id', lookup: { entityId: 'example:stage', column: '' } }] })).toEqual(['invalid_derivation'])
    expect(derive({ derive: [{ input: 'missing_id', lookup: { entityId: 'example:stage', column: 'pipeline_id' } }] })).toEqual(['missing_column'])
    expect(derive({ derive: [{ input: 'stage_id', lookup: { entityId: 'example:missing', column: 'pipeline_id' } }] })).toEqual(['unknown_entity'])
    expect(derive({ derive: [{ input: 'stage_id', lookup: { entityId: 'example:stage', column: 'name' } }] })).toEqual(['missing_column'])
  })

  test('route without id segment and command without ids', () => {
    expect(codes({ routes: [{ entityId: 'example:deal', path: '/api/example/deals', idParam: 'id' }] }, undefined)).toEqual(['invalid_route'])
    expect(codes({ commands: [{ entityId: 'example:deal', commandIds: [] }] }, undefined)).toEqual(['invalid_command'])
  })
})

describe('access scope registry', () => {
  afterEach(() => resetAccessScopeRegistryForTests())

  test('is empty and valid before registration (inert)', () => {
    const registry = getAccessScopeRegistry()
    expect(registry.invalid).toBe(false)
    expect(registry.entities.size).toBe(0)
  })

  test('indexes bindings per entity', () => {
    registerAccessScopeDeclarationEntries([entry(validDeclarations)])
    assertAccessScopeDeclarationsAgainstMetadata(metadata)
    const deal = getAccessScopeEntityBindings('example:deal')
    expect(deal?.relationship?.moduleId).toBe('example')
    expect(deal?.fields).toHaveLength(1)
    expect(getAccessScopeEntityBindings('example:deal_note')?.parent?.parent.entityId).toBe('example:deal')
    expect(getAccessScopeRegistry().commands.get('example.deals.update')?.entityId).toBe('example:deal')
    expect(getAccessScopeRegistry().dimensions.has('supplier')).toBe(true)
  })

  test('structural errors throw at registration and leave the registry invalid', () => {
    expect(() => registerAccessScopeDeclarationEntries([
      entry({ bindings: [defineParentBinding({ entityId: 'example:deal', parent: { entityId: 'example:deal', column: 'id' } })] }),
    ])).toThrow(/parent_cycle/)
    expect(getAccessScopeRegistry().invalid).toBe(true)
  })

  test('metadata errors are logged once and keep the registry valid', () => {
    registerAccessScopeDeclarationEntries([entry({
      ...validDeclarations,
      bindings: [...(validDeclarations.bindings ?? []), defineFieldBinding({ entityId: 'example:missing', readFeature: 'example.missing.view', fields: ['x'] })],
    })])
    expect(() => assertAccessScopeDeclarationsAgainstMetadata(metadata)).not.toThrow()
    expect(() => assertAccessScopeDeclarationsAgainstMetadata(metadata)).not.toThrow()
    const registry = getAccessScopeRegistry()
    expect(registry.invalid).toBe(false)
    expect(registry.entities.has('example:deal')).toBe(true)
    expect([...registry.failedEntityIds]).toEqual(['example:missing'])
    expect(accessScopeRegistryDenialFor('example:missing')).toBe('access_scopes.invalid_binding')
    expect(accessScopeRegistryDenialFor('example:deal')).toBeNull()
  })

  test('skips declarations whose required modules are disabled', () => {
    const globals = globalThis as Record<string, unknown>
    const key = '__openMercatoModulesRegistry__'
    const previous = globals[key]
    globals[key] = [{ id: 'access_scopes' }]
    try {
      registerAccessScopeDeclarationEntries([entry({ ...validDeclarations, requiredModules: ['example'] })])
      expect(getAccessScopeRegistry().entities.size).toBe(0)
      globals[key] = [{ id: 'access_scopes' }, { id: 'example' }]
      registerAccessScopeDeclarationEntries([entry({ ...validDeclarations, requiredModules: ['example'] })])
      expect(getAccessScopeRegistry().entities.has('example:deal')).toBe(true)
    } finally {
      globals[key] = previous
    }
  })

  test('keeps declarations with required modules when the module registry is not loaded', () => {
    registerAccessScopeDeclarationEntries([entry({ ...validDeclarations, requiredModules: ['example'] })])
    expect(getAccessScopeRegistry().entities.has('example:deal')).toBe(true)
  })

  test('rejects a malformed requiredModules list', () => {
    expect(codes({ ...validDeclarations, requiredModules: [''] })).toContain('invalid_entry')
  })

  test('the built-in declarations require the customers module', () => {
    expect(accessScopes.requiredModules).toEqual(['customers'])
  })

  test('a failed bootstrap makes every entity fail closed', () => {
    registerAccessScopeDeclarationEntries([entry(validDeclarations)])
    const globals = globalThis as Record<string, unknown>
    const key = BOOTSTRAP_REGISTRATIONS_FAILED_KEY
    const previous = globals[key]
    globals[key] = true
    try {
      expect(accessScopeRegistryDenialFor('example:deal')).toBe('access_scopes.invalid_registry')
      expect(accessScopeRegistryDenialFor('example:anything')).toBe('access_scopes.invalid_registry')
    } finally {
      globals[key] = previous
    }
  })
})

describe('access scope generator plugin', () => {
  test('is required, type-only and targets data/access-scopes.ts', () => {
    const [plugin] = generatorPlugins
    expect(plugin).toMatchObject({ id: 'access_scopes.declarations', required: true, conventionFile: 'data/access-scopes.ts' })
    const source = fs.readFileSync(path.join(__dirname, '..', 'generators.ts'), 'utf8')
    expect(source).toMatch(/^  required: true,$/m)
    expect(source).not.toMatch(/^import (?!type)/m)
  })

  test('emits a registry wired into bootstrap registrations', () => {
    const [plugin] = generatorPlugins
    const output = plugin.buildOutput({
      importSection: "import * as ACCESS_SCOPES_DECLARATIONS_x from '@open-mercato/example/modules/x/data/access-scopes'",
      entriesLiteral: plugin.configExpr('ACCESS_SCOPES_DECLARATIONS_x', 'x'),
    })
    expect(output).toContain('export const accessScopeDeclarationEntries')
    expect(output).toContain("moduleId: 'x'")
    expect(plugin.bootstrapRegistration?.buildCall('entries')).toBe('registerAccessScopeDeclarationEntries(entries)')
  })

  test('accepts the shipped declaration files at generate time', async () => {
    const [plugin] = generatorPlugins
    const files = [
      { moduleId: 'access_scopes', sourceFile: path.join(__dirname, '..', 'data', 'access-scopes.ts') },
      { moduleId: 'access_scope_fixtures', sourceFile: path.join(__dirname, '..', '..', 'access_scope_fixtures', 'data', 'access-scopes.ts') },
    ]
    const entries = files.map((file) => ({
      ...file,
      importPath: file.sourceFile,
      importName: `ACCESS_SCOPES_DECLARATIONS_${file.moduleId}`,
      readSource: () => fs.readFileSync(file.sourceFile, 'utf8'),
    }))
    await expect(Promise.resolve(plugin.validate?.({ pluginId: plugin.id, entries }))).resolves.toBeUndefined()
  })

  test('rejects bad declarations at generate time', async () => {
    const [plugin] = generatorPlugins
    const entries = [{
      moduleId: 'broken',
      sourceFile: '/broken/data/access-scopes.ts',
      importPath: '@example/broken',
      importName: 'ACCESS_SCOPES_DECLARATIONS_broken',
      readSource: () => "export const accessScopes = { bindings: [defineRestrictionBinding({ entityId: 'a:b', dimension: 'nope', column: 'c' })] }",
    }]
    await expect(Promise.resolve().then(() => plugin.validate?.({ pluginId: plugin.id, entries }))).rejects.toThrow(/undeclared dimension "nope"/)
  })
})

describe('access scope declaration source validation', () => {
  const source = (moduleId: string, text: string) => ({
    moduleId,
    sourceFile: `/${moduleId}/data/access-scopes.ts`,
    importPath: `@example/${moduleId}`,
    importName: `ACCESS_SCOPES_DECLARATIONS_${moduleId}`,
    readSource: () => text,
  })
  const messages = (...entries: ReturnType<typeof source>[]) => validateAccessScopeDeclarationSources(entries).map((issue) => `${issue.moduleId}: ${issue.message}`)

  test('resolves string constants, nested objects and comments', () => {
    expect(messages(source('one', `
      import { defineDimension, defineRestrictionBinding, defineParentBinding, defineRoute, defineCommandBinding } from '../lib/declarations'
      const SUPPLIER = 'supplier'
      // defineRoute({ path: 'commented-out' })
      export const accessScopes = {
        dimensions: [defineDimension({ code: SUPPLIER, labelKey: 'x', valueSource: { kind: 'static', values: [] } })],
        bindings: [
          defineRestrictionBinding({ entityId: 'a:product', dimension: SUPPLIER, via: { extensionEntityId: 'a:link', field: 'supplier_id', joinOn: 'product_id' }, nullPolicy: 'allow' }),
          ...['a:variant'].map((entityId) => defineParentBinding({ entityId, parent: { entityId: 'a:product', column: 'product_id' } })),
        ],
        routes: [defineRoute({ entityId: 'a:product', path: '/api/a/products/[id]', idParam: 'id' })],
        commands: [defineCommandBinding({ entityId: 'a:product', commandIds: ['a.products.update'], action: 'update' })],
      }
      export default accessScopes
    `))).toEqual([])
  })

  test('reports each structural problem with its module', () => {
    expect(messages(
      source('first', `export default { dimensions: [defineDimension({ code: 'Bad Code' }), defineDimension({ code: 'custom.region' }), defineDimension({ code: 'region' })] }`),
      source('second', `export const accessScopes = {
        dimensions: [defineDimension({ code: "region" })],
        bindings: [
          defineRestrictionBinding({ entityId: 'a:b', dimension: 'region', column: 'region', via: { extensionEntityId: 'x:y', field: 'f', joinOn: 'j' } }),
          defineRestrictionBinding({ entityId: 'a:b', dimension: 'region', via: { extensionEntityId: 'x:y', field: 'f' }, nullPolicy: 'maybe' }),
          defineParentBinding({ entityId: 'a:c', parent: { entityId: 'a:b' } }),
        ],
        routes: [
          defineRoute({ entityId: 'a:b', path: '/api/a/b/[id]', idParam: 'id' }),
          defineRoute({ entityId: 'a:b', path: '/api/a/b/[id]', idParam: 'id' }),
          defineRoute({ entityId: 'a:b', path: 'a/b', idParam: 'id' }),
        ],
        commands: [defineCommandBinding({ entityId: 'a:b', commandIds: ['a.b.archive'], action: 'archive' })],
      }`),
      source('third', 'const accessScopes = {}'),
    )).toEqual([
      'third: /third/data/access-scopes.ts exports neither "accessScopes" nor a default declarations object',
      'first: Dimension code "Bad Code" is not a lowercase dotted identifier',
      'first: Dimension code "custom.region" uses the reserved "custom." prefix',
      'second: Dimension "region" is already declared by module "first"',
      'second: Restriction binding for "region" must declare exactly one of column or via',
      'second: Restriction binding has an incomplete via (extensionEntityId, field and joinOn are required)',
      'second: Restriction binding has nullPolicy "maybe" (expected "deny" or "allow")',
      'second: Parent binding needs parent.entityId and parent.column',
      'second: Route "/api/a/b/[id]" is declared more than once',
      'second: Route "a/b" must start with /api/ and contain its idParam segment "[id]"',
      'second: Command declaration has an unknown action "archive"',
    ])
  })

  test('validates relationship bindings and derivations from source', () => {
    expect(messages(
      source('first', `export const accessScopes = { bindings: [
        defineRelationshipBinding({ entityId: 'a:deal', owner: ['owner_user_id'], team: { kind: 'owner_team' } }),
        defineRelationshipBinding({ entityId: 'a:task', team: { kind: 'department' } }),
        defineRelationshipBinding({ entityId: 'a:note', hierarchy: true }),
      ] }`),
      source('second', `const DEAL = 'a:deal'
      export const accessScopes = { bindings: [
        defineRelationshipBinding({ entityId: DEAL, assignee: ['assignee_user_id'] }),
        defineRestrictionBinding({ entityId: 'a:product', dimension: 'x', via: { extensionEntityId: 'a:l', field: 'f', joinOn: 'j' }, derive: [] }),
      ] }`),
    )).toEqual([
      'first: Relationship binding has an unknown team source "department" (expected owner_team, record_team or assignments)',
      'first: Relationship binding on "a:note" needs owner or assignee columns, or the assignments team source',
      'second: Relationship binding for "a:deal" is already declared by module "first"',
      'second: Restriction binding names undeclared dimension "x"',
      'second: Restriction binding for "x" declares derive on a via binding (derive applies to column bindings only)',
    ])
  })

  test('skips checks it cannot decide from source text', () => {
    expect(messages(source('dynamic', `
      import { CODE } from './elsewhere'
      export const accessScopes = {
        dimensions: [defineDimension({ code: CODE })],
        bindings: [defineRestrictionBinding({ entityId: 'a:b', dimension: 'other', column: 'c' }), defineRestrictionBinding({ ...shared })],
        routes: [defineRoute(routeConfig)],
      }
    `))).toEqual([])
  })

  test('accepts the compiled JavaScript shape of declaration files', () => {
    expect(messages(source('compiled', [
      'import { defineDimension, defineRestrictionBinding } from "../lib/declarations.js";',
      'const CODE = "supplier";',
      'const accessScopes = { dimensions: [defineDimension({ code: CODE })], bindings: [defineRestrictionBinding({ entityId: "a:b", dimension: CODE, column: "supplier_id" })] };',
      'var access_scopes_default = accessScopes;',
      'export { accessScopes, access_scopes_default as default };',
    ].join('\n')))).toEqual([])
  })
})
