import fs from 'node:fs'
import path from 'node:path'
import { extractModuleFacts } from '../module-facts'

function findCoreSrcRoot(): string {
  let dir = __dirname
  for (let depth = 0; depth < 10; depth += 1) {
    const candidate = path.join(dir, 'packages', 'core', 'src', 'modules')
    if (fs.existsSync(candidate)) return candidate
    dir = path.dirname(dir)
  }
  throw new Error('[internal] could not locate packages/core/src/modules from the test directory')
}

describe('module-facts customers fixture (T1 anti-drift guard)', () => {
  const coreSrcRoot = findCoreSrcRoot()
  const facts = extractModuleFacts({ moduleId: 'customers', coreSrcRoot })

  it('locks the source-derived customers entity surface in colon-form ids', () => {
    expect(facts.module).toBe('customers')
    expect(facts.entities).toHaveLength(33)
    expect(facts.entities.map((entity) => entity.class)).toEqual(expect.arrayContaining([
      'CustomerCompanyRelationshipType', 'CustomerContactPoint', 'CustomerDealLineItem', 'CustomerDealLineCreateReceipt',
    ]))
    expect(facts.entities).toContainEqual(expect.objectContaining({
      id: 'customers:customer_email_thread_summary',
      class: 'CustomerEmailThreadSummary',
      table: 'customer_email_thread_summaries',
    }))
    expect(facts.entities).toContainEqual(expect.objectContaining({
      id: 'customers:customer_email_thread_summary_epoch',
      class: 'CustomerEmailThreadSummaryEpoch',
      table: 'customer_email_thread_summary_epochs',
    }))
    expect(facts.entities).toContainEqual(expect.objectContaining({
      id: 'customers:customer_company_identifier',
      class: 'CustomerCompanyIdentifier',
      table: 'customer_company_identifiers',
    }))
    expect(facts.entities).toContainEqual(expect.objectContaining({
      id: 'customers:customer_deal_line_item',
      class: 'CustomerDealLineItem',
      table: 'customer_deal_line_items',
    }))
    expect(facts.entities).toContainEqual(expect.objectContaining({
      id: 'customers:customer_deal_line_create_receipt',
      class: 'CustomerDealLineCreateReceipt',
      table: 'customer_deal_line_create_receipts',
    }))
    expect(facts.entities.every((entity) => entity.id.startsWith('customers:'))).toBe(true)
    expect(facts.entities[0]).toMatchObject({ id: 'customers:customer_entity' })
    for (const entity of facts.entities) {
      expect(entity.class.length).toBeGreaterThan(0)
      expect(entity.table.length).toBeGreaterThan(0)
    }
  })

  it('locks customers events, acl, search, and notification surfaces', () => {
    expect(facts.events).toHaveLength(60)
    expect(facts.events.map((event) => event.id)).toEqual(expect.arrayContaining([
      'customers.company_identifier.created',
      'customers.company_identifier.updated',
      'customers.company_identifier.deleted',
      'customers.contact_point.created',
      'customers.contact_point.updated',
      'customers.contact_point.deleted',
      'customers.deal_line_item.created',
      'customers.deal_line_item.updated',
      'customers.deal_line_item.deleted',
    ]))
    // +1: CRM email thread summary added `customers.email.summarize` (generating a
    // summary; reading a stored one needs only `customers.interactions.view`).
    expect(facts.aclFeatures).toHaveLength(24)
    expect(facts.aclFeatures).toContain('customers.email.summarize')
    expect(facts.aclFeatures).toContain('sales.reopen')
    // `customers:customer_entity` and `customers:customer_interaction` are policy-only
    // (`enabled: false`) entries added for #11831 search field policies.
    // `customers:customer_email_thread_summary` and its `_epoch` sibling are also
    // `enabled: false`: stored AI summaries are deliberately kept out of search.
    expect(facts.searchEntities).toEqual([
      'customers:customer_person_profile',
      'customers:customer_company_profile',
      'customers:customer_comment',
      'customers:customer_deal',
      'customers:customer_activity',
      'customers:customer_todo_link',
      'customers:customer_company_identifier',
      'customers:customer_deal_line_item',
      'customers:customer_deal_line_create_receipt',
      'customers:customer_email_thread_summary',
      'customers:customer_email_thread_summary_epoch',
      'customers:customer_entity',
      'customers:customer_interaction',
    ])
    expect(facts.notifications).toEqual(['customers.deal.won', 'customers.deal.lost'])
  })

  it('locks the real cli commands and host table ids, not the abbreviated spec example', () => {
    expect(facts.cli).toEqual([
      'seed-dictionaries',
      'seed-examples',
      'seed-stresstest',
      'seed-perf',
      'interactions:backfill',
      'phone-digests:backfill',
      'lookup-hashes:backfill',
    ])
    expect(facts.hostTokens.tableIds).toEqual([
      'customers.companies.list',
      'customers.deals.list',
      'customers.people.list',
      'customers.todos.list',
    ])
    expect(facts.hostTokens.entityIds).toEqual(['customers:customer_entity'])
    expect(facts.diTokens).toEqual([])
  })

  it('exposes the pipeline deal card as a bound component override target', () => {
    expect(facts.extensionSurfaces?.hosts.find((host) => host.id === 'section:customers.deals.pipelineCard')).toMatchObject({
      family: 'component-handle',
      resolution: 'exact',
      bound: true,
    })
  })

  it('omits API route auth and warns when no module registry is provided', () => {
    expect(facts.apiRoutes).toEqual([])
    expect(facts.warnings.some((warning) => warning.includes('module registry unavailable'))).toBe(true)
  })

  it('locks the module metadata surface extracted from index.ts', () => {
    expect(facts.title).toBe('Customer Relationship Management')
    expect(facts.description).toBe('Core CRM capabilities for people, companies, deals, and activities.')
  })
})
