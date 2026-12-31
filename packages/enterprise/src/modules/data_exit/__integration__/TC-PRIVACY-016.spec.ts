import { randomInt, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { decryptEntityFieldWithAesGcm, looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { createKmsService, resolveReadDeks } from '@open-mercato/shared/lib/encryption/kms'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { createExportOrganization, getRunDetail, removeFixtures } from './helpers/dataExit'
import {
  assertZeroResidueViolations,
  formatResidueViolations,
  scanPublicSchemaResidue,
  validateStructuredLeafPaths,
  VAT_ART226_ADDRESS_SNAPSHOT_LEAF_PATHS,
  VAT_ART226_CUSTOMER_SNAPSHOT_LEAF_PATHS,
  VAT_ART226_DOCUMENT_ADDRESS_COLUMNS,
  type OperationalTableException,
  type RetainedRowAllowlistRule,
} from './helpers/residueScanner'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'sales', 'audit_logs', 'entities', 'query_index'],
}

/**
 * Only operational tables explicitly mandated by the operational retention spec
 * (`2026-11-16-operational-retention-pruners.md`) may appear here, and only if
 * proven necessary during live execution. Default is empty (strict zero-exception).
 */
const MANDATED_OPERATIONAL_EXCEPTIONS: readonly OperationalTableException[] = []

type AuditEntry = { id: string; snapshotBefore: unknown; snapshotAfter: unknown }

type ErasureReportShape = {
  certificateSha256?: string
  notCovered?: unknown[]
  classes?: Array<{
    classId?: string
    retained?: Array<{ table?: string; reason?: string; count?: number }>
  }>
}

async function readAuthenticatedAuditEntries(
  request: APIRequestContext,
  token: string,
  orgId: string,
  resourceId: string,
): Promise<AuditEntry[]> {
  const response = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `/api/audit_logs/audit-logs/actions?resourceId=${resourceId}`,
    { token, selectedOrgId: orgId },
  )
  expect(response.status()).toBe(200)
  return (await readJsonSafe<{ items: AuditEntry[] }>(response))?.items ?? []
}

async function readRawAuditStorage(auditId: string, tenantId: string, orgId: string) {
  return withClient(async (client) => {
    const result = await client.query<{
      stripped_at: Date | null
      snapshot_before: unknown
      snapshot_after: unknown
      command_payload: unknown
    }>(
      `select stripped_at, snapshot_before, snapshot_after, command_payload from action_logs
       where id = $1 and tenant_id = $2 and organization_id = $3`,
      [auditId, tenantId, orgId],
    )
    return result.rows[0]
  })
}

async function decryptStoredFieldValue(
  value: unknown,
  tenantId: string,
  encryptionEnabled: boolean,
  aadContext: { entityId: string; field: string; recordId?: string | null },
): Promise<unknown> {
  if (value === null || value === undefined) return value
  if (typeof value !== 'string') return value
  if (!looksLikeEncryptedPayload(value)) {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  expect(encryptionEnabled, 'Encrypted payload should only exist when tenant data encryption is enabled').toBe(true)
  const keys = await resolveReadDeks(createKmsService(), tenantId)
  const aad = { tenantId, ...aadContext }
  for (const { key } of keys) {
    const decrypted = decryptEntityFieldWithAesGcm(value, key, aad)
    if (decrypted === null) continue
    const plaintext = looksLikeEncryptedPayload(decrypted) ? decryptEntityFieldWithAesGcm(decrypted, key, aad) : decrypted
    if (plaintext !== null) {
      try {
        return JSON.parse(plaintext)
      } catch {
        return plaintext
      }
    }
  }
  throw new Error('[internal] Could not authenticate a stored encrypted erasure field')
}

async function readStoredRunPrivacyFields(
  runId: string,
  tenantId: string,
  orgId: string,
  encryptionEnabled: boolean,
) {
  const row = await withClient(async (client) => {
    const result = await client.query<{ subject_request: unknown; erasure_report: unknown }>(
      `select subject_request, erasure_report from data_exit_runs
       where id = $1 and tenant_id = $2 and organization_id = $3`,
      [runId, tenantId, orgId],
    )
    return result.rows[0]
  })
  expect(row).toBeDefined()
  if (!encryptionEnabled) {
    if (typeof row?.subject_request === 'string') {
      expect(looksLikeEncryptedPayload(row.subject_request)).toBe(false)
    }
    if (typeof row?.erasure_report === 'string') {
      expect(looksLikeEncryptedPayload(row.erasure_report)).toBe(false)
    }
  } else {
    expect(typeof row?.subject_request === 'string' && looksLikeEncryptedPayload(row.subject_request)).toBe(true)
    expect(typeof row?.erasure_report === 'string' && looksLikeEncryptedPayload(row.erasure_report)).toBe(true)
  }
  return {
    subjectRequest: await decryptStoredFieldValue(row?.subject_request, tenantId, encryptionEnabled, {
      entityId: 'data_exit:data_exit_run',
      field: 'subject_request',
      recordId: runId,
    }),
    erasureReport: (await decryptStoredFieldValue(
      row?.erasure_report,
      tenantId,
      encryptionEnabled,
      {
        entityId: 'data_exit:data_exit_run',
        field: 'erasure_report',
        recordId: runId,
      },
    )) as ErasureReportShape | null,
  }
}

function createPerRunMarkers() {
  const marker = `RESIDUE_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const phoneDigits = String(randomInt(10_000_000, 99_999_999))
  const phoneMarker = `+48559${phoneDigits}`
  const email = `${marker.toLowerCase()}@example.com`
  return { marker, phoneMarker, email }
}

test('TC-PRIVACY-016: schema-wide column-level residue scan finds zero residual subject PII after permanent hard delete', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const encryptionEnabled = isTenantDataEncryptionEnabled()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)

    const { marker, phoneMarker, email } = createPerRunMarkers()

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: {
        firstName: 'Zero',
        lastName: marker,
        displayName: `Zero ${marker}`,
        primaryEmail: email,
        primaryPhone: phoneMarker,
      },
    })
    expect(personRes.status()).toBe(201)
    const personId = (await readJsonSafe<{ id?: string }>(personRes))?.id ?? ''
    expect(personId).toBeTruthy()

    const addressRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/addresses', {
      token,
      selectedOrgId: org.id,
      data: { entityId: personId, addressLine1: `Addr ${marker}`, isPrimary: true },
    })
    expect(addressRes.status()).toBe(201)
    const addressId = (await readJsonSafe<{ id: string }>(addressRes))?.id ?? ''
    expect(addressId).toBeTruthy()

    // Confirm marker is observable in authenticated audit read before erasure (person + dependent address)
    const auditIds = new Map<string, string>()
    for (const resourceId of [personId, addressId]) {
      await expect
        .poll(async () => {
          const auditEntry = (await readAuthenticatedAuditEntries(request, token, org.id, resourceId)).find((entry) =>
            JSON.stringify(entry.snapshotAfter ?? null).includes(marker),
          )
          if (auditEntry) auditIds.set(resourceId, auditEntry.id)
          return auditEntry?.id
        })
        .toBeTruthy()
      const before = await readRawAuditStorage(auditIds.get(resourceId)!, org.tenantId, org.id)
      expect(before?.stripped_at).toBeNull()
      expect(before?.snapshot_after).not.toBeNull()
    }

    // When encryption is disabled, prove the schema-wide scanner sees the plaintext marker pre-erasure
    if (!encryptionEnabled) {
      const preEraseScan = await scanPublicSchemaResidue({ marker })
      expect(preEraseScan.scannedTables.length).toBeGreaterThan(50)
      expect(preEraseScan.hits.some((hit) => hit.table === 'customer_entities')).toBe(true)
      expect(preEraseScan.hits.some((hit) => hit.table === 'customer_addresses')).toBe(true)
    }

    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = (await readJsonSafe<{
      planHash: string
      confirmationPhrase: string
      canApply: boolean
      notCovered: unknown[]
    }>(previewRes))!
    expect(preview.canApply).toBe(true)
    expect(preview.notCovered).toEqual([])

    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
        reasonCode: 'dsr_art17_request',
      },
    })
    expect(submitRes.status()).toBe(202)
    const { runId } = (await readJsonSafe<{ runId: string }>(submitRes))!
    cleanup.unshift(() =>
      withClient(async (client) => {
        await client.query('delete from data_exit_run_items where run_id = $1', [runId])
        await client.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')
    const detail = await getRunDetail(request, token, runId)
    expect(detail.body?.run.status).toBe('completed')
    expect(detail.body).toHaveProperty('erasureReport')
    expect(JSON.stringify(detail.body).toLowerCase()).not.toContain(marker.toLowerCase())
    expect(JSON.stringify(detail.body)).not.toContain(phoneMarker)

    // Verify both person and dependent address audit rows had their payload columns cleared
    for (const [resourceId, auditId] of auditIds) {
      const after = await readRawAuditStorage(auditId, org.tenantId, org.id)
      expect(after?.stripped_at).toBeTruthy()
      expect(after?.snapshot_before).toBeNull()
      expect(after?.snapshot_after).toBeNull()
      expect(after?.command_payload).toBeNull()
      expect(JSON.stringify(await readAuthenticatedAuditEntries(request, token, org.id, resourceId))).not.toContain(
        marker,
      )
    }

    // Read back stored erasure request and report (via authenticated decryption when encryption is active)
    const stored = await readStoredRunPrivacyFields(runId, org.tenantId, org.id, encryptionEnabled)
    expect(stored.subjectRequest).toMatchObject({
      subjects: [{ kind: 'customers:person', id: personId }],
      identifiers: [],
    })
    expect(stored.erasureReport).toEqual(expect.objectContaining({ certificateSha256: expect.any(String) }))
    expect(JSON.stringify(stored).toLowerCase()).not.toContain(marker.toLowerCase())
    expect(JSON.stringify(stored)).not.toContain(phoneMarker)

    // Schema-wide column-level residue scan across every public base table text/varchar/jsonb column
    const markerScan = await scanPublicSchemaResidue({
      marker,
      allowlist: [],
      operationalExceptions: MANDATED_OPERATIONAL_EXCEPTIONS,
    })
    expect(markerScan.scannedTables.length).toBeGreaterThan(50)
    expect(markerScan.scannedColumnCount).toBeGreaterThan(200)
    expect(markerScan.scannedTables).toEqual(
      expect.arrayContaining([
        'customer_entities',
        'customer_addresses',
        'sales_orders',
        'action_logs',
        'entity_indexes',
        'data_exit_runs',
      ]),
    )
    assertZeroResidueViolations(markerScan)

    const phoneScan = await scanPublicSchemaResidue({
      marker: phoneMarker,
      allowlist: [],
      operationalExceptions: MANDATED_OPERATIONAL_EXCEPTIONS,
    })
    assertZeroResidueViolations(phoneScan)

    // Verify zero lingering rows (including soft-deleted index rows) for the hard-deleted subject
    await withClient(async (client) => {
      const personCount = await client.query<{ count: number }>(
        'select count(*)::int as count from customer_entities where id = $1',
        [personId],
      )
      expect(personCount.rows[0]?.count).toBe(0)

      const addressCount = await client.query<{ count: number }>(
        'select count(*)::int as count from customer_addresses where id = $1 and tenant_id = $2 and organization_id = $3',
        [addressId, org.tenantId, org.id],
      )
      expect(addressCount.rows[0]?.count).toBe(0)

      const indexResidue = await client.query<{ count: number }>(
        'select count(*)::int as count from entity_indexes where tenant_id = $1 and entity_id = $2',
        [org.tenantId, personId],
      )
      expect(indexResidue.rows[0]?.count).toBe(0)
    })
  } finally {
    await removeFixtures(cleanup)
  }
})

test('TC-PRIVACY-016: schema-wide residue scan enforces exact retained-row and JSONB leaf-path allowlists and flags disallowed injections (negative control)', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const encryptionEnabled = isTenantDataEncryptionEnabled()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)

    const { marker, phoneMarker, email } = createPerRunMarkers()

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: {
        firstName: 'Buyer',
        lastName: marker,
        displayName: `Buyer ${marker}`,
        primaryEmail: email,
        primaryPhone: phoneMarker,
      },
    })
    expect(personRes.status()).toBe(201)
    const personId = (await readJsonSafe<{ id?: string }>(personRes))?.id ?? ''
    expect(personId).toBeTruthy()
    cleanup.unshift(() =>
      withClient(async (client) => {
        await client.query('delete from customer_addresses where entity_id = $1', [personId])
        await client.query('delete from customer_people where entity_id = $1', [personId])
        await client.query('delete from customer_entities where id = $1', [personId])
      }),
    )

    const addressRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/addresses', {
      token,
      selectedOrgId: org.id,
      data: { entityId: personId, addressLine1: `Home ${marker}`, isPrimary: true },
    })
    expect(addressRes.status()).toBe(201)
    const addressId = (await readJsonSafe<{ id?: string }>(addressRes))?.id ?? ''
    expect(addressId).toBeTruthy()

    // Seed a commercial order + invoice + document address + note carrying allowed VAT buyer fields AND disallowed PII
    const orderId = randomUUID()
    const invoiceId = randomUUID()
    const salesAddressId = randomUUID()
    const salesNoteId = randomUUID()
    await withClient(async (client) => {
      await client.query(
        `insert into sales_orders (
           id, organization_id, tenant_id, order_number, currency_code,
           customer_entity_id, customer_snapshot, billing_address_snapshot,
           comments, internal_notes, external_reference, customer_reference, metadata,
           created_at, updated_at
         )
         values (
           $1, $2, $3, $4, 'EUR',
           $5, $6::jsonb, $7::jsonb,
           $8, $9, $10, $11, $12::jsonb,
           now(), now()
         )`,
        [
          orderId,
          org.id,
          org.tenantId,
          `ORD-RES16-${marker.slice(-8)}`,
          personId,
          JSON.stringify({
            customer: {
              id: personId,
              kind: 'person',
              displayName: `Buyer ${marker}`,
              primaryEmail: email,
              primaryPhone: phoneMarker,
              personProfile: { firstName: 'Buyer', lastName: marker },
            },
            contact: { email, phone: phoneMarker, note: `Contact ${marker}` },
          }),
          JSON.stringify({
            name: `Buyer ${marker}`,
            addressLine1: `Invoice Street ${marker}`,
            city: 'Warsaw',
            country: 'PL',
            email,
            phone: phoneMarker,
            deliveryNote: `Drop off ${marker}`,
          }),
          `Private order comment ${marker}`,
          `Internal staff note ${marker}`,
          `EXT-${marker}`,
          `CUSTREF-${marker}`,
          JSON.stringify({ secretMemo: `Meta ${marker}`, phone: phoneMarker }),
        ],
      )
      await client.query(
        `insert into sales_invoices (
           id, organization_id, tenant_id, order_id, invoice_number, currency_code, metadata, created_at, updated_at
         )
         values ($1, $2, $3, $4, $5, 'EUR', $6::jsonb, now(), now())`,
        [
          invoiceId,
          org.id,
          org.tenantId,
          orderId,
          `INV-RES16-${marker.slice(-8)}`,
          JSON.stringify({ invoiceNote: `InvMeta ${marker}` }),
        ],
      )
      await client.query(
        `insert into sales_document_addresses (
           id, organization_id, tenant_id, document_id, document_kind, order_id,
           name, purpose, address_line1, custom_values, created_at, updated_at
         )
         values ($1, $2, $3, $4, 'order', $4, $5, $6, $7, $8::jsonb, now(), now())`,
        [
          salesAddressId,
          org.id,
          org.tenantId,
          orderId,
          `Buyer ${marker}`,
          `Purpose ${marker}`,
          `Invoice Street ${marker}`,
          JSON.stringify({ gateCode: `Gate ${marker}` }),
        ],
      )
      await client.query(
        `insert into sales_notes (
           id, organization_id, tenant_id, context_type, context_id, order_id, body, created_at, updated_at
         )
         values ($1, $2, $3, 'order', $4, $4, $5, now(), now())`,
        [salesNoteId, org.id, org.tenantId, orderId, `Sales note ${marker} ${phoneMarker}`],
      )
    })
    cleanup.unshift(() =>
      withClient(async (client) => {
        await client.query('delete from sales_notes where id = $1', [salesNoteId])
        await client.query('delete from sales_document_addresses where id = $1', [salesAddressId])
        await client.query('delete from sales_invoices where id = $1', [invoiceId])
        await client.query('delete from sales_orders where id = $1', [orderId])
      }),
    )

    // Preview + apply erasure with fallback_anonymize so commercial order is legally retained & minimized
    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = (await readJsonSafe<{
      planHash: string
      confirmationPhrase: string
      canApply: boolean
      notCovered: unknown[]
    }>(previewRes))!
    expect(preview.canApply).toBe(true)
    expect(preview.notCovered).toEqual([])

    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
        reasonCode: 'dsr_art17_request',
      },
    })
    expect(submitRes.status()).toBe(202)
    const { runId } = (await readJsonSafe<{ runId: string }>(submitRes))!
    cleanup.unshift(() =>
      withClient(async (client) => {
        await client.query('delete from data_exit_run_items where run_id = $1', [runId])
        await client.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')
    const detail = await getRunDetail(request, token, runId)
    expect(detail.body?.run.status).toBe('completed')

    // Confirm the erasure report explicitly declared legal_retention on sales_orders before allowing retained-row paths
    const stored = await readStoredRunPrivacyFields(runId, org.tenantId, org.id, encryptionEnabled)
    const reportedRetained = (stored.erasureReport?.classes ?? []).flatMap((c) => c.retained ?? [])
    expect(reportedRetained).toEqual(
      expect.arrayContaining([expect.objectContaining({ table: 'sales_orders', reason: 'legal_retention' })]),
    )

    // Exact fixture-specific allowlist: ONLY this retained orderId and salesAddressId, ONLY VAT Art. 226 buyer-block columns/leaf paths
    const retainedAllowlist: RetainedRowAllowlistRule[] = [
      {
        table: 'sales_orders',
        rowId: orderId,
        retentionReason: 'legal_retention',
        column: 'customer_snapshot',
        allowedLeafPaths: VAT_ART226_CUSTOMER_SNAPSHOT_LEAF_PATHS,
      },
      {
        table: 'sales_orders',
        rowId: orderId,
        retentionReason: 'legal_retention',
        column: 'billing_address_snapshot',
        allowedLeafPaths: VAT_ART226_ADDRESS_SNAPSHOT_LEAF_PATHS,
      },
      {
        table: 'sales_orders',
        rowId: orderId,
        retentionReason: 'legal_retention',
        column: 'shipping_address_snapshot',
        allowedLeafPaths: VAT_ART226_ADDRESS_SNAPSHOT_LEAF_PATHS,
      },
      ...VAT_ART226_DOCUMENT_ADDRESS_COLUMNS.map((column) => ({
        table: 'sales_document_addresses',
        rowId: salesAddressId,
        retentionReason: 'legal_retention',
        column,
      })),
    ]

    // 1. Schema-wide scan for marker with exact retained-row/leaf-path allowlist -> zero violations
    const postEraseScan = await scanPublicSchemaResidue({
      marker,
      allowlist: retainedAllowlist,
      operationalExceptions: MANDATED_OPERATIONAL_EXCEPTIONS,
    })
    assertZeroResidueViolations(postEraseScan)

    // Phone number is NEVER allowlisted even on legally retained orders -> strict empty allowlist
    const postErasePhoneScan = await scanPublicSchemaResidue({
      marker: phoneMarker,
      allowlist: [],
      operationalExceptions: MANDATED_OPERATIONAL_EXCEPTIONS,
    })
    assertZeroResidueViolations(postErasePhoneScan)

    if (!encryptionEnabled) {
      // Plaintext SQL visibility check: verify the allowlist actually matched the retained VAT Art. 226 buyer block (non-vacuous)
      expect(postEraseScan.allowlistedHits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            table: 'sales_orders',
            column: 'customer_snapshot',
            rowId: orderId,
            classification: 'allowlisted_retained',
            matchedLeafPaths: expect.arrayContaining([
              'customer.displayName',
              'customer.personProfile.lastName',
            ]),
            disallowedLeafPaths: [],
          }),
          expect.objectContaining({
            table: 'sales_orders',
            column: 'billing_address_snapshot',
            rowId: orderId,
            classification: 'allowlisted_retained',
            matchedLeafPaths: expect.arrayContaining(['name', 'addressLine1']),
            disallowedLeafPaths: [],
          }),
          expect.objectContaining({
            table: 'sales_document_addresses',
            column: 'name',
            rowId: salesAddressId,
            classification: 'allowlisted_retained',
          }),
          expect.objectContaining({
            table: 'sales_document_addresses',
            column: 'address_line1',
            rowId: salesAddressId,
            classification: 'allowlisted_retained',
          }),
        ]),
      )
    } else {
      // Encryption-on counterpart: decrypt retained sales_orders columns and validate exact VAT Art. 226 leaf paths
      const rawOrder = await withClient(async (client) => {
        const res = await client.query<{
          customer_snapshot: unknown
          billing_address_snapshot: unknown
          comments: unknown
          internal_notes: unknown
          metadata: unknown
        }>(
          `select customer_snapshot, billing_address_snapshot, comments, internal_notes, metadata
             from sales_orders where id = $1`,
          [orderId],
        )
        return res.rows[0]
      })
      expect(rawOrder).toBeDefined()
      expect(rawOrder?.comments).toBeNull()
      expect(rawOrder?.internal_notes).toBeNull()
      expect(rawOrder?.metadata).toBeNull()

      const decryptedCustomer = await decryptStoredFieldValue(
        rawOrder?.customer_snapshot,
        org.tenantId,
        encryptionEnabled,
        {
          entityId: 'sales:sales_order',
          field: 'customer_snapshot',
          recordId: orderId,
        },
      )
      const customerPaths = validateStructuredLeafPaths(
        decryptedCustomer,
        marker,
        VAT_ART226_CUSTOMER_SNAPSHOT_LEAF_PATHS,
      )
      expect(customerPaths.parseError).toBeUndefined()
      expect(customerPaths.disallowedLeafPaths).toEqual([])
      expect(customerPaths.matchedLeafPaths).toEqual(
        expect.arrayContaining(['customer.displayName', 'customer.personProfile.lastName']),
      )
      expect(JSON.stringify(decryptedCustomer)).not.toContain(phoneMarker)
      expect(JSON.stringify(decryptedCustomer).toLowerCase()).not.toContain(email.toLowerCase())

      const decryptedBilling = await decryptStoredFieldValue(
        rawOrder?.billing_address_snapshot,
        org.tenantId,
        encryptionEnabled,
        {
          entityId: 'sales:sales_order',
          field: 'billing_address_snapshot',
          recordId: orderId,
        },
      )
      const billingPaths = validateStructuredLeafPaths(
        decryptedBilling,
        marker,
        VAT_ART226_ADDRESS_SNAPSHOT_LEAF_PATHS,
      )
      expect(billingPaths.parseError).toBeUndefined()
      expect(billingPaths.disallowedLeafPaths).toEqual([])
      expect(billingPaths.matchedLeafPaths).toEqual(expect.arrayContaining(['name', 'addressLine1']))
      expect(JSON.stringify(decryptedBilling)).not.toContain(phoneMarker)
      expect(JSON.stringify(decryptedBilling).toLowerCase()).not.toContain(email.toLowerCase())
    }

    // 2. Explicit negative control A: temporarily seed marker into a disallowed scalar column on the legally retained row
    const originalOrderSnapshot = await withClient(async (client) => {
      const res = await client.query<{ comments: string | null; customer_snapshot: unknown }>(
        'select comments, customer_snapshot from sales_orders where id = $1',
        [orderId],
      )
      return res.rows[0]
    })
    expect(originalOrderSnapshot).toBeDefined()

    try {
      await withClient((client) =>
        client.query('update sales_orders set comments = $1 where id = $2', [
          `Negative control disallowed scalar ${marker}`,
          orderId,
        ]),
      )

      const scalarNegativeScan = await scanPublicSchemaResidue({
        marker,
        allowlist: retainedAllowlist,
        operationalExceptions: MANDATED_OPERATIONAL_EXCEPTIONS,
      })
      expect(scalarNegativeScan.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            table: 'sales_orders',
            column: 'comments',
            rowId: orderId,
            classification: 'disallowed',
          }),
        ]),
      )
      const scalarFailureMessage = formatResidueViolations(scalarNegativeScan)
      expect(scalarFailureMessage).toContain('table=sales_orders')
      expect(scalarFailureMessage).toContain('column=comments')
      expect(scalarFailureMessage).toContain(`row=${orderId}`)
      expect(() => assertZeroResidueViolations(scalarNegativeScan)).toThrow(/sales_orders[\s\S]*comments/)
    } finally {
      await withClient((client) =>
        client.query('update sales_orders set comments = $1 where id = $2', [
          originalOrderSnapshot?.comments ?? null,
          orderId,
        ]),
      )
    }

    // 3. Explicit negative control B: temporarily seed marker into a disallowed JSONB leaf path inside an allowlisted column on the legally retained row
    try {
      await withClient((client) =>
        client.query('update sales_orders set customer_snapshot = $1::jsonb where id = $2', [
          JSON.stringify({
            customer: {
              id: personId,
              kind: 'person',
              displayName: `Buyer ${marker}`,
              primaryEmail: email,
            },
          }),
          orderId,
        ]),
      )

      const leafNegativeScan = await scanPublicSchemaResidue({
        marker,
        allowlist: retainedAllowlist,
        operationalExceptions: MANDATED_OPERATIONAL_EXCEPTIONS,
      })
      expect(leafNegativeScan.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            table: 'sales_orders',
            column: 'customer_snapshot',
            rowId: orderId,
            classification: 'disallowed',
            disallowedLeafPaths: ['customer.primaryEmail'],
          }),
        ]),
      )
      const leafFailureMessage = formatResidueViolations(leafNegativeScan)
      expect(leafFailureMessage).toContain('table=sales_orders')
      expect(leafFailureMessage).toContain('column=customer_snapshot')
      expect(leafFailureMessage).toContain('customer.primaryEmail')
      expect(leafFailureMessage).toContain(`row=${orderId}`)
      expect(() => assertZeroResidueViolations(leafNegativeScan)).toThrow(
        /sales_orders[\s\S]*customer_snapshot[\s\S]*customer\.primaryEmail/,
      )
    } finally {
      await withClient((client) =>
        client.query('update sales_orders set customer_snapshot = $1::jsonb where id = $2', [
          originalOrderSnapshot?.customer_snapshot == null
            ? null
            : JSON.stringify(originalOrderSnapshot.customer_snapshot),
          orderId,
        ]),
      )
    }

    // Verify clean state is restored after negative controls
    const restoredScan = await scanPublicSchemaResidue({
      marker,
      allowlist: retainedAllowlist,
      operationalExceptions: MANDATED_OPERATIONAL_EXCEPTIONS,
    })
    assertZeroResidueViolations(restoredScan)
  } finally {
    await removeFixtures(cleanup)
  }
})
