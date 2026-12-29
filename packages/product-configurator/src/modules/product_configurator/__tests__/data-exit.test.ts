import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import configuratorDataExit from '../data-exit'
import configuratorPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const MODEL_ID = '33333333-3333-4333-8333-333333333333'
const VERSION_ID = '44444444-4444-4444-8444-444444444444'
const PRODUCT_ID = '55555555-5555-4555-8555-555555555555'

describe('product_configurator data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract and preserves privacy registration', () => {
    const validated = validateDataExitDeclaration('product_configurator', configuratorDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'product_configurator', declaration: configuratorDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(configuratorPrivacy.dataClasses).toEqual([])
    expect(Object.keys(configuratorPrivacy.exemptTables ?? {}).sort()).toEqual([
      'product_configurator_model_versions',
      'product_configurator_models',
    ])
  })

  it('matches every migration snapshot column while omitting tenant_id, digests, and opaque JSON definitions', () => {
    const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{ name: string; columns: Record<string, unknown> }>
    }
    const tables = new Map(snapshot.tables.map((t) => [t.name, Object.keys(t.columns)]))
    const modelPolicy = configuratorDataExit.gdprReturn!.entities!['product_configurator:configuration_model']
    const versionPolicy = configuratorDataExit.gdprReturn!.entities!['product_configurator:configuration_model_version']

    expect(tables.get('product_configurator_models')).toBeDefined()
    for (const field of modelPolicy.allowFields ?? []) {
      expect(tables.get('product_configurator_models')).toContain(field)
    }
    expect(tables.get('product_configurator_model_versions')).toBeDefined()
    for (const field of versionPolicy.allowFields ?? []) {
      expect(tables.get('product_configurator_model_versions')).toContain(field)
    }

    expect(
      projectGdprReturnRecord(
        {
          id: MODEL_ID,
          tenant_id: TENANT_ID,
          organization_id: ORG_ID,
          product_id: PRODUCT_ID,
          model_key: 'desk-pro',
          title: 'Desk Pro',
          currency_code: 'USD',
          draft_definition: { groups: [] },
          draft_digest: 'sha256:secret',
          latest_version_id: VERSION_ID,
          created_at: '2026-12-01T00:00:00.000Z',
          updated_at: '2026-12-01T00:00:00.000Z',
          deleted_at: null,
          extra_unreviewed: 'omit-me',
        },
        modelPolicy,
      ).projected,
    ).toEqual({
      id: MODEL_ID,
      organization_id: ORG_ID,
      product_id: PRODUCT_ID,
      model_key: 'desk-pro',
      title: 'Desk Pro',
      currency_code: 'USD',
      latest_version_id: VERSION_ID,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
      deleted_at: null,
    })

    expect(
      projectGdprReturnRecord(
        {
          id: VERSION_ID,
          tenant_id: TENANT_ID,
          organization_id: ORG_ID,
          model_id: MODEL_ID,
          version: 1,
          definition: { groups: [] },
          validation_report: { ok: true },
          digest: 'sha256:secret',
          published_at: '2026-12-01T00:00:00.000Z',
          extra_unreviewed: 'omit-me',
        },
        versionPolicy,
      ).projected,
    ).toEqual({
      id: VERSION_ID,
      organization_id: ORG_ID,
      model_id: MODEL_ID,
      version: 1,
      published_at: '2026-12-01T00:00:00.000Z',
    })
  })
})
