/**
 * DELIV-01: the queue worker runs plain Node, where the Next-only `@/` alias
 * does not resolve. Datasets and embed hosts must therefore reach the
 * registries through `bootstrap-registrations.generated.ts` (generator plugin
 * `bootstrapRegistration`), never only through the dynamic `@/` import.
 */
jest.mock('@/.mercato/generated/reports-datasets.generated', () => {
  throw new Error("Cannot find package '@/.mercato' (plain Node worker)")
})
jest.mock('@/.mercato/generated/reports-embed-hosts.generated', () => {
  throw new Error("Cannot find package '@/.mercato' (plain Node worker)")
})

import { defineDataset, type Dataset } from '@open-mercato/shared/modules/reports/dsl'
import type { ReportEmbedHostDeclaration } from '@open-mercato/shared/modules/reports/embed-hosts'
import { generatorPlugins } from '../generators'
import {
  __resetRegisteredDatasets,
  listAllDatasets,
  loadDataset,
  registerReportsDatasets,
} from '../lib/datasets-registry'
import { __resetRegisteredEmbedHosts, listEmbedHosts, registerReportEmbedHosts } from '../lib/embed-hosts-registry'

const DEALS: Dataset = defineDataset({
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'customers.reports.datasets.deals.label',
  entityType: 'customers:deal',
  fields: [{ key: 'id', labelKey: 'customers.fields.id', kind: 'id' }],
})

function pluginById(id: string) {
  const plugin = generatorPlugins.find((candidate) => candidate.id === id)
  if (!plugin) throw new Error(`plugin ${id} missing`)
  return plugin
}

function importedName(statement: string): { name: string; from: string } {
  const match = /^import \{ (\w+) \} from '([^']+)'$/.exec(statement)
  if (!match) throw new Error(`unexpected import statement: ${statement}`)
  return { name: match[1], from: match[2] }
}

afterEach(() => {
  __resetRegisteredDatasets()
  __resetRegisteredEmbedHosts()
})

describe('reports generator plugins: bootstrap registration', () => {
  test.each([
    ['reports.datasets', 'reportsDatasetConfigEntries', 'registerReportsDatasets'],
    ['reports.embed-hosts', 'reportEmbedHostConfigEntries', 'registerReportEmbedHosts'],
  ])('%s registers its entries at bootstrap', async (pluginId, entriesExport, registerFn) => {
    const plugin = pluginById(pluginId)
    const registration = plugin.bootstrapRegistration
    expect(registration).toBeDefined()
    expect(registration!.entriesExportName).toBe(entriesExport)
    // The generated output file must export the entries the bootstrap file imports.
    const output = plugin.buildOutput({ importSection: '', entriesLiteral: '' })
    expect(output).toContain(`export const ${entriesExport}`)
    expect(registration!.buildCall(entriesExport)).toBe(`${registerFn}(${entriesExport})`)
    // The registration import names a real package path (no `@/` alias) exporting the function.
    expect(registration!.registrationImports).toHaveLength(1)
    const { name, from } = importedName(registration!.registrationImports[0])
    expect(name).toBe(registerFn)
    expect(from.startsWith('@open-mercato/core/modules/reports/')).toBe(true)
    const mod = (await import(from)) as Record<string, unknown>
    expect(typeof mod[registerFn]).toBe('function')
  })
})

describe('dataset registry outside Next', () => {
  test('without a bootstrap registration the `@/` fallback fails (the worker bug)', async () => {
    await expect(loadDataset('customers.deals', new Set(['*']))).rejects.toThrow()
  })

  test('registered datasets resolve without the `@/` alias', async () => {
    registerReportsDatasets([
      { moduleId: 'customers', datasets: [DEALS] },
      { moduleId: 'empty', datasets: [] },
    ])
    expect((await loadDataset('customers.deals', new Set(['*'])))?.id).toBe('customers.deals')
    expect(await loadDataset('nope.unknown', new Set(['*']))).toBeUndefined()
    expect((await listAllDatasets()).map((dataset) => dataset.id)).toEqual(['customers.deals'])
  })

  test('the registry is shared through globalThis (Next bundle and dist module see one registry)', async () => {
    registerReportsDatasets([{ moduleId: 'customers', datasets: [DEALS] }])
    let isolated: typeof import('../lib/datasets-registry') | null = null
    jest.isolateModules(() => {
      isolated = require('../lib/datasets-registry') as typeof import('../lib/datasets-registry')
    })
    expect((await isolated!.loadDataset('customers.deals', new Set(['*'])))?.id).toBe('customers.deals')
  })
})

describe('embed host registry outside Next', () => {
  test('registered hosts resolve without the `@/` alias', async () => {
    const host: ReportEmbedHostDeclaration = {
      spotId: 'customers.person.detail:after-header',
      hostEntityId: 'customers.person',
      placements: { 'after-header': 'customers.person.detail:after-header' },
      bindableFields: [{ path: 'person.id', kind: 'id' }],
    }
    registerReportEmbedHosts([{ moduleId: 'customers', hosts: [host] }])
    const hosts = await listEmbedHosts()
    expect(hosts.map((entry) => entry.hostEntityId)).toEqual(['customers.person'])
  })
})
