import path from 'node:path'
import { extractModuleFacts, renderModuleFactsJson, renderModuleFactsMarkdown } from '../module-facts'

const REPO_ROOT = path.resolve(__dirname, '../../../../../..')

describe('module-facts privacy metadata extraction', () => {
  it('extracts source-linked privacy data classes and exempt tables from customers/privacy.ts', () => {
    const facts = extractModuleFacts({
      moduleId: 'customers',
      moduleRoot: path.join(REPO_ROOT, 'packages', 'core', 'src', 'modules', 'customers'),
      sourcePackage: '@open-mercato/core',
    })

    expect(facts.privacy).toBeDefined()
    expect(facts.privacy?.sourcePath).toContain('privacy.ts')
    expect(facts.privacy?.dataClasses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'customers.people',
          handler: 'customersPrivacyHandler',
          erasePhase: 'root',
          subjectKinds: ['customers:person'],
          source: expect.objectContaining({
            exportName: 'privacy',
            line: expect.any(Number),
          }),
        }),
      ]),
    )
    expect(facts.privacy?.exemptTables.some((entry) => entry.table === 'customer_companies')).toBe(true)
    expect(facts.ownedContracts?.privacy?.some((entry) => entry.id === 'customers.people')).toBe(true)
    expect(facts.factSources?.some((entry) => entry.kind === 'privacy' && entry.id === 'customers.people')).toBe(true)

    const markdown = renderModuleFactsMarkdown(facts)
    expect(markdown).toContain('## Privacy')
    expect(markdown).toContain('customers.people')

    const json = JSON.parse(renderModuleFactsJson({ customers: facts }))
    expect(json.customers.privacy.dataClasses[0].id).toBe('customers.people')
  })

  it('extracts source-linked privacy metadata from the reference example module', () => {
    const facts = extractModuleFacts({
      moduleId: 'example',
      moduleRoot: path.join(REPO_ROOT, 'apps', 'mercato', 'src', 'modules', 'example'),
      sourceKind: 'local-reference',
      portableSourceRoot: 'src/modules/example',
    })

    expect(facts.privacy?.dataClasses.map((c) => c.id)).toEqual([
      'example.customer_priorities',
      'example.todo_bulk_operations',
    ])
    expect(facts.privacy?.exemptTables.map((e) => e.table)).toEqual([
      'example_items',
      'example_todo_brands',
      'example_todo_erp_links',
      'todos',
    ])
  })
})
