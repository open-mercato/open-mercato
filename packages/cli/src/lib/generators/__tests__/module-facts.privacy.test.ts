import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  extractAllModuleFacts,
  extractLocalReferenceModuleFacts,
  extractModuleFacts,
  renderModuleFactsDirectory,
  renderModuleFactsJson,
  renderModuleFactsMarkdown,
} from '../module-facts'
import {
  discoverLocalReferenceModuleSource,
  discoverPackageModuleSources,
} from '../module-facts-discovery'
import { createResolver } from '../../resolver'
import {
  collectGenerateWatchStructureSnapshot,
  diffGenerateWatchStructureSnapshots,
} from '../../generate-watch-structure'
import { planGenerateWatchChanges } from '../../generate-watch-plan'

const REPO_ROOT = path.resolve(__dirname, '../../../../../..')

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

describe('module-facts privacy metadata extraction and rendering', () => {
  it('exposes retention, tenant purge and data-exit declaration facts', () => {
    const moduleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-metadata-'))
    try {
      writeFile(path.join(moduleRoot, 'privacy.ts'), `
        export default {
          dataClasses: [{
            id: 'records.entries',
            labelKey: 'records.privacy.entries',
            retentionMinDays: 30,
            retentionRecommendedDays: null,
            retentionSetting: 'records.days',
            retentionInstallationDefault: { envVar: 'OM_RECORDS_ENTRIES_RETENTION_DAYS', defaultDays: 365 },
            retentionPolicy: { mode: 'configurable' },
          }],
          operationalRetention: [{
            key: 'records:prune',
            name: 'Prune records',
            tables: ['record_entries'],
            targetPayload: { dryRun: false },
          }],
          tenantPurge: {
            record_entries: {
              kind: 'parent_links',
              links: [{ column: 'record_id', parentTable: 'records', parentColumn: 'id' }],
            },
          },
        }
      `)
      const extract = () => extractModuleFacts({ moduleId: 'records', moduleRoot, sourcePackage: '@app' })
      expect(extract().dataExit).toEqual({ declared: false })
      writeFile(path.join(moduleRoot, 'data-exit.ts'), 'export default {}')
      const facts = extract()
      const json = JSON.parse(renderModuleFactsJson({ records: facts })).records
      expect(json.dataExit).toEqual({ declared: true, sourcePath: expect.stringContaining('data-exit.ts') })
      expect(json.privacy.dataClasses[0]).toMatchObject({
        labelKey: 'records.privacy.entries',
        retentionMinDays: 30,
        retentionRecommendedDays: null,
        retentionInstallationDefault: { envVar: 'OM_RECORDS_ENTRIES_RETENTION_DAYS', defaultDays: 365 },
        retentionPolicy: { mode: 'configurable' },
      })
      expect(json.privacy.operationalRetention).toEqual([{
        key: 'records:prune',
        name: 'Prune records',
        tables: ['record_entries'],
        targetPayload: { dryRun: false },
      }])
      expect(json.privacy.tenantPurge).toEqual({
        record_entries: {
          kind: 'parent_links',
          links: [{ column: 'record_id', parentTable: 'records', parentColumn: 'id' }],
        },
      })
      expect(renderModuleFactsMarkdown(facts)).toContain('data-exit.ts')
    } finally {
      fs.rmSync(moduleRoot, { recursive: true, force: true })
    }
  })

  it('extracts source-linked privacy data classes, exempt tables, and full owned metadata from customers/privacy.ts', () => {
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
          supportedEraseModes: ['anonymize', 'hard_delete'],
          identifierKinds: ['email', 'person_id', 'phone', 'tax_id'],
          source: expect.objectContaining({
            exportName: 'privacy',
            line: expect.any(Number),
          }),
        }),
      ]),
    )
    expect(facts.privacy?.exemptTables.some((entry) => entry.table === 'customer_companies')).toBe(true)

    const peopleOwned = facts.ownedContracts?.privacy?.find((entry) => entry.id === 'customers.people')
    expect(peopleOwned?.metadata).toEqual(
      expect.objectContaining({
        entryKind: 'data_class',
        erasePhase: 'root',
        eraseMode: 'delete',
        handler: 'customersPrivacyHandler',
        supportedEraseModes: ['anonymize', 'hard_delete'],
        identifierKinds: ['email', 'person_id', 'phone', 'tax_id'],
      }),
    )

    const exemptOwned = facts.ownedContracts?.privacy?.find((entry) => entry.id === 'exempt:customer_companies')
    expect(exemptOwned?.metadata).toEqual({
      entryKind: 'exempt_table',
      table: 'customer_companies',
      reason: 'Company entities; not a natural person',
    })

    expect(facts.factSources?.some((entry) => entry.kind === 'privacy' && entry.id === 'customers.people')).toBe(true)
    expect(facts.factSources?.some((entry) => entry.kind === 'privacy' && entry.id === 'exempt:customer_companies')).toBe(true)

    const markdown = renderModuleFactsMarkdown(facts)
    expect(markdown).toContain('## Privacy')
    expect(markdown).toContain('customers.people')
    expect(markdown).toContain('supportedEraseModes=anonymize, hard_delete')
    expect(markdown).toContain('identifierKinds=email, person_id, phone, tax_id')
    expect(markdown).toContain('reason=Company entities; not a natural person')

    const json = JSON.parse(renderModuleFactsJson({ customers: facts }))
    expect(json.customers.privacy.dataClasses.map((dataClass: { id: string }) => dataClass.id)).toEqual([
      'customers.email_thread_summaries',
      'customers.people',
    ])
  })

  it('emits retentionSetting, supportedEraseModes, identifierKinds, and sanitized exemption reasons in directory rendering', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-facts-dir-'))
    try {
      const moduleRoot = path.join(tmpRoot, 'bookings')
      writeFile(
        path.join(moduleRoot, 'index.ts'),
        "export const metadata = { name: 'bookings', title: 'Bookings' }\n",
      )
      writeFile(
        path.join(moduleRoot, 'privacy.ts'),
        [
          'export const privacy = {',
          '  dataClasses: [',
          '    {',
          "      id: 'bookings.reservations',",
          "      subjectKinds: ['customers:person'],",
          "      identifierKinds: ['person_id', 'email'],",
          "      tables: ['bookings'],",
          "      derivedStores: ['search_index'],",
          "      handler: 'bookingsPrivacyHandler',",
          "      eraseMode: 'anonymize',",
          "      erasePhase: 'dependant',",
          "      supportedEraseModes: ['anonymize', 'hard_delete'],",
          "      capabilities: ['export', 'erase', 'prune_expired'],",
          "      retentionSetting: 'bookings.retention.reservationDays',",
          '    },',
          '  ],',
          '  exemptTables: {',
          "    booking_rooms: { reason: 'Room catalog | no personal data\\nstatic reference' },",
          '  },',
          '}',
          'export default privacy',
          '',
        ].join('\n'),
      )

      const facts = extractModuleFacts({
        moduleId: 'bookings',
        moduleRoot,
        sourcePackage: '@open-mercato/bookings',
      })

      const classOwned = facts.ownedContracts?.privacy?.find((entry) => entry.id === 'bookings.reservations')
      expect(classOwned?.metadata).toEqual({
        entryKind: 'data_class',
        erasePhase: 'dependant',
        eraseMode: 'anonymize',
        handler: 'bookingsPrivacyHandler',
        subjectKinds: ['customers:person'],
        tables: ['bookings'],
        derivedStores: ['search_index'],
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['erase', 'export', 'prune_expired'],
        identifierKinds: ['email', 'person_id'],
        retentionSetting: 'bookings.retention.reservationDays',
      })

      const exemptOwned = facts.ownedContracts?.privacy?.find((entry) => entry.id === 'exempt:booking_rooms')
      expect(exemptOwned?.metadata).toEqual({
        entryKind: 'exempt_table',
        table: 'booking_rooms',
        reason: 'Room catalog | no personal data\nstatic reference',
      })

      const directory = renderModuleFactsDirectory(facts)
      expect(directory.index).toContain('- [Privacy](privacy.md)')
      expect(directory.index.trimEnd()).toMatch(/<!-- end module facts: bookings — \d+ sections -->$/)

      const privacySection = directory.sections.find((section) => section.slug === 'privacy')
      expect(privacySection).toBeDefined()
      expect(privacySection?.markdown).toContain('# bookings — Privacy')
      expect(privacySection?.markdown).toContain('supportedEraseModes=anonymize, hard_delete')
      expect(privacySection?.markdown).toContain('identifierKinds=email, person_id')
      expect(privacySection?.markdown).toContain('retentionSetting=bookings.retention.reservationDays')
      expect(privacySection?.markdown).toContain('reason=Room catalog \\| no personal data static reference')
      expect(privacySection?.markdown).toContain(
        '(../../../../node_modules/@open-mercato/bookings/src/modules/bookings/privacy.ts#L',
      )
      expect(privacySection?.markdown.trimEnd()).toMatch(/<!-- end module facts section: bookings\/privacy -->$/)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('preserves v1 and v2 additive compatibility for privacy facts including retentionSetting', () => {
    const sources = discoverPackageModuleSources(createResolver(REPO_ROOT)).filter((source) =>
      ['audit_logs', 'auth', 'customers', 'security'].includes(source.moduleId),
    )
    const v1 = extractAllModuleFacts({ sources, factsContractVersion: 1, unresolvedFirstPartyTargets: 'collect' })
    const v2 = extractAllModuleFacts({ sources, factsContractVersion: 2, unresolvedFirstPartyTargets: 'collect' })

    const v1Json = JSON.parse(renderModuleFactsJson(v1.factsByModule))
    const v2Json = JSON.parse(renderModuleFactsJson(v2.factsByModule))

    for (const bundle of [v1Json, v2Json]) {
      expect(bundle.audit_logs.privacy.dataClasses).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            retentionSetting: 'audit_logs.retention.actionLogDays',
            supportedEraseModes: ['anonymize', 'hard_delete'],
          }),
        ]),
      )
      const auditOwned = bundle.audit_logs.ownedContracts.privacy.find(
        (entry: { metadata?: { retentionSetting?: string } }) =>
          entry.metadata?.retentionSetting === 'audit_logs.retention.actionLogDays',
      )
      expect(auditOwned).toBeDefined()
      expect(auditOwned.metadata.supportedEraseModes).toEqual(['anonymize', 'hard_delete'])
      expect(bundle.customers.ownedContracts.privacy).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'exempt:customer_companies',
            metadata: expect.objectContaining({
              reason: 'Company entities; not a natural person',
            }),
          }),
        ]),
      )
    }

    // Existing v1 vs v2 contract behavior remains intact.
    const v1SecurityOverride = v1Json.security.extensionSurfaces.contributions.find(
      (entry: { id: string }) => entry.id.includes('section:auth.login.form'),
    )
    const v2SecurityOverride = v2Json.security.extensionSurfaces.contributions.find(
      (entry: { id: string }) => entry.id.includes('section:auth.login.form'),
    )
    expect(v1SecurityOverride.details.mode).toBe('replace')
    expect(v2SecurityOverride.details.mode).toBe('wrapper')

    const auditDir = v2.directoryByModule.audit_logs
    const auditPrivacy = auditDir.sections.find((section) => section.slug === 'privacy')
    expect(auditPrivacy?.markdown).toContain('retentionSetting=audit_logs.retention.actionLogDays')
  })

  it('extracts and renders source-linked privacy metadata from the reference example module without Enterprise leaks', () => {
    const templateRoot = path.join(REPO_ROOT, 'packages', 'create-app', 'template')
    const reference = discoverLocalReferenceModuleSource({ appRoot: templateRoot, moduleId: 'example' })
    expect(reference).not.toBeNull()

    const publicSources = discoverPackageModuleSources(createResolver(REPO_ROOT)).filter(
      (source) => source.from !== '@open-mercato/enterprise' && !source.from?.startsWith('@open-mercato/enterprise-'),
    )

    const { entry, directory } = extractLocalReferenceModuleFacts({
      packageSources: publicSources,
      reference: reference!,
    })

    expect(entry.runtimeSelected).toBe(false)
    expect(entry.sourceKind).toBe('local-reference')
    expect(entry.facts.privacy?.dataClasses.map((c) => c.id)).toEqual([
      'example.customer_priorities',
      'example.todo_bulk_operations',
    ])
    expect(entry.facts.privacy?.exemptTables.map((e) => e.table)).toEqual([
      'example_items',
      'example_todo_brands',
      'example_todo_erp_links',
      'todos',
    ])

    const prioritiesOwned = entry.facts.ownedContracts?.privacy?.find(
      (fact) => fact.id === 'example.customer_priorities',
    )
    expect(prioritiesOwned?.metadata).toEqual(
      expect.objectContaining({
        supportedEraseModes: ['anonymize', 'hard_delete'],
        identifierKinds: ['person_id'],
      }),
    )

    expect(directory.index).toContain('- [Privacy](privacy.md)')
    const privacySection = directory.sections.find((section) => section.slug === 'privacy')
    expect(privacySection).toBeDefined()
    expect(privacySection?.markdown).toContain('example.customer_priorities')
    expect(privacySection?.markdown).toContain('supportedEraseModes=anonymize, hard_delete')
    expect(privacySection?.markdown).toContain('identifierKinds=person_id')
    expect(privacySection?.markdown).toContain('reason=Reference demo catalog items without subject identifiers or personal data.')
    expect(privacySection?.markdown).toContain('(../../../../src/modules/example/privacy.ts#L')
    expect(privacySection?.markdown).not.toContain('node_modules')
    expect(JSON.stringify(entry)).not.toContain('@open-mercato/enterprise')
  })

  it('tracks privacy.ts add, edit, transitive helper edit, and delete in generate watch mode', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-privacy-watch-'))
    try {
      const appModule = path.join(tmpRoot, 'app', 'src', 'modules', 'bookings')
      const pkgModule = path.join(tmpRoot, 'packages', 'core', 'src', 'modules', 'bookings')
      const modulesFile = path.join(tmpRoot, 'app', 'src', 'modules.ts')
      writeFile(modulesFile, "export const enabledModules = [{ id: 'bookings', from: '@app' }]\n")
      writeFile(path.join(appModule, 'index.ts'), "export const metadata = { name: 'bookings' }\n")
      fs.mkdirSync(pkgModule, { recursive: true })

      const options = {
        modulesFile,
        moduleRoots: [{ appBase: appModule, pkgBase: pkgModule, moduleId: 'bookings', from: '@app' }],
      }
      const capture = () => collectGenerateWatchStructureSnapshot(options)

      const baseline = capture()
      const privacyPath = path.join(appModule, 'privacy.ts')
      const helperPath = path.join(appModule, 'lib', 'privacy-tables.ts')
      writeFile(helperPath, "export const BOOKINGS_TABLES = ['bookings']\n")
      writeFile(
        privacyPath,
        [
          "import { BOOKINGS_TABLES } from './lib/privacy-tables'",
          'export default { dataClasses: [{ id: "bookings.bookings", tables: BOOKINGS_TABLES }], exemptTables: {} }',
          '',
        ].join('\n'),
      )

      const addedSnapshot = capture()
      const addedChanges = diffGenerateWatchStructureSnapshots(baseline, addedSnapshot)
      expect(addedChanges).toContainEqual(
        expect.objectContaining({ kind: 'add', category: 'registry-convention', path: privacyPath }),
      )
      const addedPlan = planGenerateWatchChanges(addedChanges)
      expect(addedPlan.mode).toBe('incremental')
      expect(addedPlan.groups).toEqual(['registry'])
      expect(addedPlan.registryOutputs).toEqual(['main', 'runtime', 'app', 'bootstrap', 'cli'])

      // Editing a transitive helper imported by privacy.ts must also trigger registry regeneration.
      writeFile(helperPath, "export const BOOKINGS_TABLES = ['bookings', 'booking_guests']\n")
      const helperEditedSnapshot = capture()
      const helperChanges = diffGenerateWatchStructureSnapshots(addedSnapshot, helperEditedSnapshot)
      expect(helperChanges).toContainEqual(
        expect.objectContaining({ kind: 'change', category: 'registry-convention', path: helperPath }),
      )
      expect(planGenerateWatchChanges(helperChanges).registryOutputs).toEqual([
        'main',
        'runtime',
        'app',
        'bootstrap',
        'cli',
      ])

      // Direct edit to privacy.ts triggers registry regeneration.
      writeFile(
        privacyPath,
        'export default { dataClasses: [], exemptTables: { bookings: { reason: "No personal data" } } }\n',
      )
      const editedSnapshot = capture()
      const editedChanges = diffGenerateWatchStructureSnapshots(helperEditedSnapshot, editedSnapshot)
      expect(editedChanges).toContainEqual(
        expect.objectContaining({ kind: 'change', category: 'registry-convention', path: privacyPath }),
      )
      expect(planGenerateWatchChanges(editedChanges).registryOutputs).toEqual([
        'main',
        'runtime',
        'app',
        'bootstrap',
        'cli',
      ])

      // Deleting privacy.ts triggers regeneration and returns checksum to baseline.
      fs.rmSync(privacyPath)
      const deletedSnapshot = capture()
      const deletedChanges = diffGenerateWatchStructureSnapshots(editedSnapshot, deletedSnapshot)
      expect(deletedChanges).toContainEqual(
        expect.objectContaining({ kind: 'delete', category: 'registry-convention', path: privacyPath }),
      )
      expect(deletedSnapshot.checksum).toBe(baseline.checksum)
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
