import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import {
  parseDecryptedFieldValue,
  TenantDataEncryptionService,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import checkoutDataExit from '../data-exit'
import checkoutEncryptionMaps from '../encryption'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential)/i

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string; nullable?: boolean }>
  foreignKeys?: Record<string, { columnNames: string[]; referencedTableName: string; referencedColumnNames: string[] }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadCheckoutOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `checkout:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function createEncryptionService() {
  const key = crypto.randomBytes(32).toString('base64')
  const em = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      const entityId = /entity_id = \?/.test(sql) ? params[0] : null
      return checkoutEncryptionMaps
        .filter((entry) => entityId === null || entry.entityId === entityId)
        .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
    }),
  }
  const kms: KmsService = {
    isHealthy: () => true,
    getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
    createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
  }
  return new TenantDataEncryptionService(em as never, { kms })
}

function parseDecryptedJsonColumns(
  row: Record<string, unknown>,
  jsonColumns: readonly string[],
): Record<string, unknown> {
  const out = { ...row }
  for (const col of jsonColumns) {
    if (typeof out[col] === 'string') {
      out[col] = parseDecryptedFieldValue(out[col])
    }
  }
  return out
}

describe('checkout data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract and preserves standard Data Exit behavior', () => {
    const validated = validateDataExitDeclaration('checkout', checkoutDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'checkout', declaration: checkoutDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('checkout')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'checkout:checkout_link_template': ['password_hash'],
      'checkout:checkout_link': ['password_hash'],
    })
  })

  it('covers 100% of checkout ORM entities and snapshot tables with direct scope columns, column parity, and safe policies', () => {
    const { entities, snapshotTables } = loadCheckoutOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(6)

    const declaredEntities = checkoutDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = checkoutDataExit.exclude ?? {}
    const expectedIds = entities.map((entry) => entry.entityId).sort()
    const coveredIds = Array.from(new Set([...Object.keys(declaredEntities), ...Object.keys(excludedEntities)])).sort()
    expect(coveredIds).toEqual(expectedIds)

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every checkout table resolves direct tenant + organization scoping rules.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('idempotency_key')
        expect(field).not.toBe('gateway_settings')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }

      for (const [column, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(column)).toBe(true)
        expect(entry.table.columns[column].type).toMatch(/^jsonb?$/)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          for (const segment of leafPath.split('.')) {
            expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
          }
        }
      }

      for (const denied of checkoutDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }
    }
  })

  it('projects decrypted checkout_transaction fields and safe JSONB leaves while omitting consent HMAC hashes, opaque custom keys, and idempotency_key', async () => {
    const encryption = createEncryptionService()
    const txRow = {
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      tenant_id: TENANT_ID,
      organization_id: ORG_ID,
      link_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
      status: 'completed',
      amount: '199.99',
      currency_code: 'EUR',
      idempotency_key: 'CLIENT_REPLAY_IDEMPOTENCY_SECRET',
      first_name: 'Anna',
      last_name: 'Nowak',
      email: 'anna@example.com',
      phone: '+48 600 123 456',
      gateway_transaction_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
      payment_status: 'captured',
      selected_price_item_id: 'tier-pro',
      ip_address: '198.51.100.42',
      user_agent: 'Mozilla/5.0',
      customer_data: {
        firstName: 'Anna',
        lastName: 'Nowak',
        email: 'anna@example.com',
        phone: '+48 600 123 456',
        companyName: 'Acme Sp. z o.o.',
        companyId: 'PL1234567890',
        address: 'Marszalkowska 1, Warsaw',
        internalGatewayToken: 'OMIT_INTERNAL_GATEWAY_TOKEN',
        customPrivateNote: 'OMIT_UNREVIEWED_CUSTOM_FIELD',
      },
      accepted_legal_consents: {
        terms: {
          title: 'Terms of Service',
          required: true,
          acceptedAt: '2026-12-01T10:00:00.000Z',
          markdownHash: 'HMAC_TERMS_SECRET_DIGEST',
        },
        privacyPolicy: {
          title: 'Privacy Policy',
          required: true,
          acceptedAt: '2026-12-01T10:00:00.000Z',
          markdownHash: 'HMAC_PRIVACY_SECRET_DIGEST',
        },
        unreviewedConsentBlob: { secret: 'OMIT_CONSENT_EXTRA' },
      },
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-01T10:05:00.000Z',
    }

    const encrypted = await encryption.encryptEntityPayload('checkout:checkout_transaction', txRow, TENANT_ID, ORG_ID)
    expect(isEncryptedPayloadShape(encrypted.email)).toBe(true)
    expect(isEncryptedPayloadShape(encrypted.customer_data)).toBe(true)
    expect(isEncryptedPayloadShape(encrypted.accepted_legal_consents)).toBe(true)

    const decryptedRaw = await encryption.decryptEntityPayload(
      'checkout:checkout_transaction',
      encrypted,
      TENANT_ID,
      ORG_ID,
    )
    const decrypted = parseDecryptedJsonColumns(decryptedRaw, ['customer_data', 'accepted_legal_consents'])

    const txPolicy = checkoutDataExit.gdprReturn!.entities!['checkout:checkout_transaction']
    const result = projectGdprReturnRecord(decrypted, txPolicy)

    expect(result.projected).toMatchObject({
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      organization_id: ORG_ID,
      link_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
      status: 'completed',
      amount: '199.99',
      currency_code: 'EUR',
      first_name: 'Anna',
      last_name: 'Nowak',
      email: 'anna@example.com',
      phone: '+48 600 123 456',
      ip_address: '198.51.100.42',
      customer_data: {
        firstName: 'Anna',
        lastName: 'Nowak',
        email: 'anna@example.com',
        phone: '+48 600 123 456',
        companyName: 'Acme Sp. z o.o.',
        companyId: 'PL1234567890',
        address: 'Marszalkowska 1, Warsaw',
      },
      accepted_legal_consents: {
        terms: {
          title: 'Terms of Service',
          required: true,
          acceptedAt: '2026-12-01T10:00:00.000Z',
        },
        privacyPolicy: {
          title: 'Privacy Policy',
          required: true,
          acceptedAt: '2026-12-01T10:00:00.000Z',
        },
      },
    })

    expect(result.omittedFields).toEqual(expect.arrayContaining(['idempotency_key', 'tenant_id']))
    expect(result.omittedNestedPaths).toEqual(
      expect.arrayContaining([
        'customer_data.internalGatewayToken',
        'customer_data.customPrivateNote',
        'accepted_legal_consents.terms.markdownHash',
        'accepted_legal_consents.privacyPolicy.markdownHash',
        'accepted_legal_consents.unreviewedConsentBlob.secret',
      ]),
    )

    const serialized = JSON.stringify(result.projected)
    for (const secret of [
      'CLIENT_REPLAY_IDEMPOTENCY_SECRET',
      'OMIT_INTERNAL_GATEWAY_TOKEN',
      'OMIT_UNREVIEWED_CUSTOM_FIELD',
      'HMAC_TERMS_SECRET_DIGEST',
      'HMAC_PRIVACY_SECRET_DIGEST',
      'OMIT_CONSENT_EXTRA',
      TENANT_ID,
    ]) {
      expect(serialized).not.toContain(secret)
    }

    // Fail-closed check: unparsed JSON strings from decryptEntityPayload are omitted rather than dumped raw.
    const unparsed = projectGdprReturnRecord(decryptedRaw, txPolicy)
    expect(unparsed.omittedFields).toEqual(expect.arrayContaining(['customer_data', 'accepted_legal_consents']))
    expect(JSON.stringify(unparsed.projected)).not.toContain('HMAC_TERMS_SECRET_DIGEST')
  })

  it('omits encrypted gateway_settings, password_hash, and object-array schemas on links/templates while projecting legal_documents and slug owners', async () => {
    const encryption = createEncryptionService()
    const linkRow = {
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4',
      tenant_id: TENANT_ID,
      organization_id: ORG_ID,
      template_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc5',
      slug: 'acme-pro-plan',
      name: 'Pro Plan Pay Link',
      pricing_mode: 'fixed',
      fixed_price_amount: '99.00',
      fixed_price_currency_code: 'USD',
      fixed_price_includes_tax: true,
      gateway_provider_key: 'stripe',
      gateway_settings: { apiSecretKey: 'STRIPE_LIVE_SECRET_999', webhookSecret: 'WHSEC_999' },
      password_hash: '$2b$10$hashedlinkpassword',
      price_list_items: [{ id: 'p1', description: 'Basic', amount: 10, currencyCode: 'USD' }],
      customer_fields_schema: [{ key: 'email', label: 'Email', kind: 'text', required: true }],
      legal_documents: {
        terms: { title: 'Terms', markdown: '# Terms', required: true, internalVersionSecret: 'OMIT_LEGAL_EXTRA' },
        privacyPolicy: { title: 'Privacy', markdown: '# Privacy', required: false },
      },
      completion_count: 5,
      active_reservation_count: 0,
      is_locked: false,
      status: 'active',
      checkout_type: 'pay_link',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
    }

    const encryptedLink = await encryption.encryptEntityPayload('checkout:checkout_link', linkRow, TENANT_ID, ORG_ID)
    expect(isEncryptedPayloadShape(encryptedLink.gateway_settings)).toBe(true)
    const decryptedLink = await encryption.decryptEntityPayload('checkout:checkout_link', encryptedLink, TENANT_ID, ORG_ID)

    const linkProjected = projectGdprReturnRecord(
      decryptedLink,
      checkoutDataExit.gdprReturn!.entities!['checkout:checkout_link'],
    )
    expect(linkProjected.projected).toMatchObject({
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4',
      organization_id: ORG_ID,
      slug: 'acme-pro-plan',
      name: 'Pro Plan Pay Link',
      gateway_provider_key: 'stripe',
      legal_documents: {
        terms: { title: 'Terms', markdown: '# Terms', required: true },
        privacyPolicy: { title: 'Privacy', markdown: '# Privacy', required: false },
      },
    })
    expect(linkProjected.omittedFields).toEqual(
      expect.arrayContaining([
        'customer_fields_schema',
        'gateway_settings',
        'password_hash',
        'price_list_items',
        'tenant_id',
      ]),
    )
    expect(linkProjected.omittedNestedPaths).toEqual(['legal_documents.terms.internalVersionSecret'])
    const serializedLink = JSON.stringify(linkProjected.projected)
    expect(serializedLink).not.toContain('STRIPE_LIVE_SECRET_999')
    expect(serializedLink).not.toContain('$2b$10$hashedlinkpassword')
    expect(serializedLink).not.toContain('OMIT_LEGAL_EXTRA')

    const slugOwnerProjected = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc6',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        slug: 'acme-pro-plan',
      },
      checkoutDataExit.gdprReturn!.entities!['checkout:checkout_link_slug_owner'],
    )
    expect(slugOwnerProjected.projected).toEqual({
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc6',
      organization_id: ORG_ID,
      slug: 'acme-pro-plan',
    })
    expect(slugOwnerProjected.omittedFields).toEqual(['tenant_id'])
  })
})
