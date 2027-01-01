/** @jest-environment node */

import { describe, expect, it } from '@jest/globals'
import fs from 'node:fs'
import path from 'node:path'
import {
  defineCommandBinding,
  defineFieldBinding,
  defineParentBinding,
  defineRestrictionBinding,
  defineRoute,
  type AccessScopeDeclarationEntry,
  type AccessScopeDeclarations,
} from '../lib/declarations'
import {
  collectCoverageSources,
  extractCommandIds,
  extractIndexedEntityIds,
  findUnboundIndexedChildren,
  findUncoveredQueryEngineRoutes,
  findUncoveredRouteReads,
  findUnmappedCommands,
  listModuleRoots,
  listStaleExemptions,
  routeUrlOfFile,
  type CoverageExemptions,
  type CoverageInput,
} from './support/accessScopeCoverage'

const REPO_ROOT = path.resolve(__dirname, '../../../../../..')
const EXEMPTIONS_PATH = path.resolve(__dirname, 'access-scopes-coverage.exemptions.json')

function readExemptions(): CoverageExemptions {
  const parsed: unknown = JSON.parse(fs.readFileSync(EXEMPTIONS_PATH, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('[internal] access scope coverage exemptions must be an object')
  }
  const record = parsed as Record<string, unknown>
  const section = (key: keyof CoverageExemptions): Record<string, string> => {
    const value = record[key]
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`[internal] access scope coverage exemptions need a "${key}" object`)
    }
    return value as Record<string, string>
  }
  return { routes: section('routes'), commands: section('commands'), children: section('children') }
}

function loadDeclarationEntries(): AccessScopeDeclarationEntry[] {
  return listModuleRoots(REPO_ROOT)
    .map((moduleRoot) => ({ moduleRoot, file: path.join(moduleRoot, 'data', 'access-scopes.ts') }))
    .filter(({ file }) => fs.existsSync(file))
    .map(({ moduleRoot, file }) => {
      const loaded = require(file) as { accessScopes?: AccessScopeDeclarations; default?: AccessScopeDeclarations }
      return { moduleId: path.basename(moduleRoot), declarations: loaded.accessScopes ?? loaded.default ?? {} }
    })
}

describe('access scope coverage of the repository', () => {
  const exemptions = readExemptions()
  const input: CoverageInput = { ...collectCoverageSources(REPO_ROOT), entries: loadDeclarationEntries(), exemptions }

  it('discovers the declarations, route, command, search and entity files', () => {
    expect(input.entries.map((entry) => entry.moduleId)).toContain('access_scopes')
    expect(input.routeFiles.length).toBeGreaterThan(0)
    expect(input.commandFiles.length).toBeGreaterThan(0)
    expect(input.searchFiles.length).toBeGreaterThan(0)
    expect(input.entityFiles.length).toBeGreaterThan(0)
  })

  it('every exemption carries a non-empty reason', () => {
    const missing = Object.entries({ ...exemptions.routes, ...exemptions.commands, ...exemptions.children })
      .filter(([, reason]) => typeof reason !== 'string' || reason.trim().length === 0)
      .map(([key]) => key)
    expect(missing).toEqual([])
  })

  it('(a) route files reading a bound entity outside the engine are declared or exempted', () => {
    expect(findUncoveredRouteReads(input)).toEqual([])
  })

  it('(b) commands of a bound entity module are mapped or exempted', () => {
    expect(findUnmappedCommands(input)).toEqual([])
  })

  it('(c) indexed child entities of a bound parent carry a parent binding', () => {
    expect(findUnboundIndexedChildren(input)).toEqual([])
  })

  it('(d) route files calling queryEngine.query on a bound entity project rows or are exempted', () => {
    expect(findUncoveredQueryEngineRoutes(input)).toEqual([])
  })

  it('exemptions do not outlive the files they cover', () => {
    expect(listStaleExemptions(input)).toEqual([])
  })
})

describe('access scope coverage detectors on fixture declarations', () => {
  const DEAL = 'fixture_crm:fixture_deal'
  const NOTE = 'fixture_crm:fixture_deal_note'
  const emptyExemptions: CoverageExemptions = { routes: {}, commands: {}, children: {} }

  const routeFile = {
    path: 'packages/fixture/src/modules/fixture_crm/api/deals/[id]/summary/route.ts',
    source: "import { FixtureDeal } from '../../../data/entities'\nexport async function GET() { return findOneWithDecryption(em, FixtureDeal, { id }) }",
  }
  const guardedRouteFile = {
    path: 'packages/fixture/src/modules/fixture_crm/api/deals/[id]/guarded/route.ts',
    source: "export async function GET() { const guard = resolveRouteRecordReadGuard(container, { auth }); return findOneWithDecryption(em, FixtureDeal, { id }) }",
  }
  const commandFile = {
    path: 'packages/fixture/src/modules/fixture_crm/commands/deals.ts',
    source: "const update = { id: 'fixture_crm.deals.update' }\nconst close = { id: 'fixture_crm.deals.close' }\nconst emitted = { id: 'fixture_crm.deal' }",
  }
  const searchFile = {
    path: 'packages/fixture/src/modules/fixture_crm/search.ts',
    source: "export const searchConfig = { entities: [{ entityId: 'fixture_crm:fixture_deal_note' }, { entityId: E.fixture_crm.fixture_deal }] }",
  }
  const entityFile = {
    path: 'packages/fixture/src/modules/fixture_crm/data/entities.ts',
    source: [
      'export class FixtureDeal {',
      "  @Property({ name: 'title' }) title!: string",
      '}',
      'export class FixtureDealNote {',
      "  @ManyToOne(() => FixtureDeal, { fieldName: 'deal_id' }) deal!: FixtureDeal",
      '}',
    ].join('\n'),
  }

  function fixtureInput(declarations: AccessScopeDeclarations, exemptions: CoverageExemptions = emptyExemptions): CoverageInput {
    return {
      entries: [{ moduleId: 'fixture_crm', declarations }],
      routeFiles: [routeFile, guardedRouteFile],
      commandFiles: [commandFile],
      searchFiles: [searchFile],
      entityFiles: [entityFile],
      exemptions,
    }
  }

  const bound: AccessScopeDeclarations = {
    bindings: [defineRestrictionBinding({ entityId: DEAL, dimension: 'territory', column: 'territory_code' })],
  }

  it('passes trivially while nothing is bound', () => {
    const input = fixtureInput({})
    expect(findUncoveredRouteReads(input)).toEqual([])
    expect(findUnmappedCommands(input)).toEqual([])
    expect(findUnboundIndexedChildren(input)).toEqual([])
  })

  it('(a) fails when a route reads a bound entity outside the engine, until it is declared or exempted', () => {
    expect(findUncoveredRouteReads(fixtureInput(bound))).toEqual(['/api/fixture_crm/deals/[id]/summary reads fixture_crm:fixture_deal'])
    const declared = { ...bound, routes: [defineRoute({ entityId: DEAL, path: '/api/fixture_crm/deals/[id]/summary', idParam: 'id' })] }
    expect(findUncoveredRouteReads(fixtureInput(declared))).toEqual([])
    const exempted = fixtureInput(bound, { ...emptyExemptions, routes: { '/api/fixture_crm/deals/[id]/summary': 'Reads only aggregate counts' } })
    expect(findUncoveredRouteReads(exempted)).toEqual([])
  })

  it('(b) fails when a command of the bound module is not mapped, until it is mapped or exempted', () => {
    expect(findUnmappedCommands(fixtureInput(bound))).toEqual(['fixture_crm.deals.close', 'fixture_crm.deals.update'])
    const mapped = { ...bound, commands: [defineCommandBinding({ entityId: DEAL, commandIds: ['fixture_crm.deals.update', 'fixture_crm.deals.close'] })] }
    expect(findUnmappedCommands(fixtureInput(mapped))).toEqual([])
    const exempted = fixtureInput(bound, { ...emptyExemptions, commands: { 'fixture_crm.deals.*': 'Fixture commands are checked elsewhere' } })
    expect(findUnmappedCommands(exempted)).toEqual([])
  })

  it('(c) fails when an indexed child of a bound parent has no parent binding', () => {
    expect(findUnboundIndexedChildren(fixtureInput(bound))).toEqual(['fixture_crm:fixture_deal_note is an indexed child of fixture_crm:fixture_deal'])
    const withParent = {
      bindings: [...(bound.bindings ?? []), defineParentBinding({ entityId: NOTE, parent: { entityId: DEAL, column: 'deal_id' } })],
    }
    expect(findUnboundIndexedChildren(fixtureInput(withParent))).toEqual([])
  })

  it('(d) fails when a route calls queryEngine.query on a bound entity without projectRows or exemption', () => {
    const directQueryRoute = {
      path: 'packages/fixture/src/modules/fixture_crm/api/deals/report/route.ts',
      source: "export async function GET() { return queryEngine.query('fixture_crm:fixture_deal', { accessSubject }) }",
    }
    const projectedQueryRoute = {
      path: 'packages/fixture/src/modules/fixture_crm/api/deals/projected/route.ts',
      source: "export async function GET() { const res = await queryEngine.query('fixture_crm:fixture_deal', { accessSubject }); return recordAccess.projectRows('fixture_crm:fixture_deal', res.items) }",
    }
    const withQueries: CoverageInput = {
      ...fixtureInput(bound),
      routeFiles: [directQueryRoute, projectedQueryRoute],
    }
    expect(findUncoveredQueryEngineRoutes(withQueries)).toEqual(['/api/fixture_crm/deals/report queries fixture_crm:fixture_deal without projectRows'])
    const exempted: CoverageInput = {
      ...withQueries,
      exemptions: { ...emptyExemptions, routes: { '/api/fixture_crm/deals/report': 'Projected by interceptor' } },
    }
    expect(findUncoveredQueryEngineRoutes(exempted)).toEqual([])
  })

  it('reports exemptions that no longer match a file', () => {
    const input = fixtureInput(bound, {
      routes: { '/api/fixture_crm/gone': 'Removed route' },
      commands: { 'fixture_crm.deals.*': 'Still matches', 'fixture_crm.gone.update': 'Removed command' },
      children: { 'fixture_crm:gone_child': 'Removed entity' },
    })
    expect(listStaleExemptions(input)).toEqual(['children:fixture_crm:gone_child', 'commands:fixture_crm.gone.update', 'routes:/api/fixture_crm/gone'])
  })

  it('derives route urls, command ids and indexed entity ids from sources', () => {
    expect(routeUrlOfFile('packages/core/src/modules/customers/api/deals/[id]/route.ts')).toBe('/api/customers/deals/[id]')
    expect(routeUrlOfFile('packages/core/src/modules/customers/api/route.ts')).toBe('/api/customers')
    expect(extractCommandIds(commandFile.source, 'fixture_crm')).toEqual(['fixture_crm.deals.close', 'fixture_crm.deals.update'])
    expect(extractIndexedEntityIds(searchFile.source)).toEqual(['fixture_crm:fixture_deal', 'fixture_crm:fixture_deal_note'])
  })
})

describe('coverage of record types with row and field bindings', () => {
  const ORDER = 'fixture_billing:fixture_order'
  const readRoute = (name: string, guard: string) => ({
    path: `packages/fixture/src/modules/fixture_billing/api/orders/${name}/route.ts`,
    source: `export async function GET() { ${guard} return findOneWithDecryption(em, FixtureOrder, { id }) }`,
  })
  const rows = 'const guard = resolveRouteRecordReadGuard(container, { auth });'
  const project = 'await access.projectRows(entityId, rows);'
  const url = '/api/fixture_billing/orders'
  const input: CoverageInput = {
    entries: [{
      moduleId: 'fixture_billing',
      declarations: {
        bindings: [
          defineRestrictionBinding({ entityId: ORDER, dimension: 'territory', column: 'territory_code' }),
          defineFieldBinding({ entityId: ORDER, fields: ['total'] }),
        ],
      },
    }],
    routeFiles: [
      readRoute('rows-only', rows),
      readRoute('fields-only', project),
      readRoute('both', `${rows} ${project}`),
      readRoute('query-checked', `${rows} await fieldHook.validateQuery(entityId, subject, use);`),
    ],
    commandFiles: [],
    searchFiles: [],
    entityFiles: [],
    exemptions: { routes: {}, commands: {}, children: {} },
  }

  it('requires the row check and the field check', () => {
    expect(findUncoveredRouteReads(input)).toEqual([`${url}/fields-only reads ${ORDER}`, `${url}/rows-only reads ${ORDER}`])
  })

  it('a #fields exemption waives only the field check', () => {
    const exemptions = { routes: { [`${url}/rows-only#fields`]: 'No field returned', [`${url}/fields-only#fields`]: 'No field returned' }, commands: {}, children: {} }
    expect(findUncoveredRouteReads({ ...input, exemptions })).toEqual([`${url}/fields-only reads ${ORDER}`])
    expect(listStaleExemptions({ ...input, exemptions })).toEqual([])
  })
})

describe('coverage of record types with only field bindings', () => {
  const INVOICE = 'fixture_billing:fixture_invoice'
  const readRoute = (name: string, guard: string) => ({
    path: `packages/fixture/src/modules/fixture_billing/api/invoices/${name}/route.ts`,
    source: `export async function GET() { ${guard} return findOneWithDecryption(em, FixtureInvoice, { id }) }`,
  })
  const input: CoverageInput = {
    entries: [{ moduleId: 'fixture_billing', declarations: { bindings: [defineFieldBinding({ entityId: INVOICE, fields: ['total'] })] } }],
    routeFiles: [
      readRoute('plain', ''),
      readRoute('rows-only', 'const guard = resolveRouteRecordReadGuard(container, { auth });'),
      readRoute('projected', 'await access.projectRows(entityId, rows);'),
      readRoute('crud', 'makeCrudRoute({});'),
    ],
    commandFiles: [{ path: 'packages/fixture/src/modules/fixture_billing/commands/invoices.ts', source: "const update = { id: 'fixture_billing.invoices.update' }" }],
    searchFiles: [],
    entityFiles: [],
    exemptions: { routes: {}, commands: {}, children: {} },
  }

  it('requires field projection on direct reads', () => {
    expect(findUncoveredRouteReads(input)).toEqual([
      `/api/fixture_billing/invoices/plain reads ${INVOICE}`,
      `/api/fixture_billing/invoices/rows-only reads ${INVOICE}`,
    ])
  })

  it('requires the commands to be mapped', () => {
    expect(findUnmappedCommands(input)).toEqual(['fixture_billing.invoices.update'])
  })
})
