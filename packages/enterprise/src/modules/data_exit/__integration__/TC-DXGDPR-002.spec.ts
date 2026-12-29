import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupRun,
  createExportOrganization,
  createRun,
  readArchiveRows,
  readRunArchive,
  removeFixtures,
} from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'entities', 'customers'],
}

test('TC-DXGDPR-002: encrypted custom field with privacyIdentifierKind national_id resolves person and renders custom-field widget', async ({
  page,
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const organization = await createExportOrganization(request, token)
    cleanup.unshift(organization.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const fieldKey = `qa_pesel_${suffix}`
    const nationalIdValue = `900101${suffix.slice(0, 5).toUpperCase()}`
    const profileFieldKey = `qa_profile_pesel_${suffix}`
    const profileNationalIdValue = `870303${suffix.slice(0, 5).toUpperCase()}`

    // 1. Register encrypted text custom fields on both customers:customer_entity and
    //    customers:customer_person_profile flagged national_id (#12007)
    const defRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/entities/definitions.batch', {
      token,
      selectedOrgId: organization.id,
      data: {
        entityId: 'customers:customer_entity',
        definitions: [
          {
            key: fieldKey,
            kind: 'text',
            isActive: true,
            configJson: {
              label: `PESEL ${suffix}`,
              encrypted: true,
              privacyIdentifierKind: 'national_id',
            },
          },
        ],
      },
    })
    expect(defRes.status(), 'POST /api/entities/definitions.batch (customer_entity) should succeed').toBe(200)
    cleanup.unshift(async () => {
      await withClient((client) =>
        client.query(
          `delete from custom_field_values where entity_id = 'customers:customer_entity' and field_key = $1 and tenant_id = $2`,
          [fieldKey, organization.tenantId],
        ),
      ).catch(() => undefined)
      await apiRequestWithSelectedOrg(request, 'DELETE', '/api/entities/definitions', {
        token,
        selectedOrgId: organization.id,
        data: { entityId: 'customers:customer_entity', key: fieldKey },
      }).catch(() => undefined)
    })

    const profileDefRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/entities/definitions.batch', {
      token,
      selectedOrgId: organization.id,
      data: {
        entityId: 'customers:customer_person_profile',
        definitions: [
          {
            key: profileFieldKey,
            kind: 'text',
            isActive: true,
            configJson: {
              label: `Profile PESEL ${suffix}`,
              encrypted: true,
              privacyIdentifierKind: 'national_id',
            },
          },
        ],
      },
    })
    expect(profileDefRes.status(), 'POST /api/entities/definitions.batch (customer_person_profile) should succeed').toBe(200)
    cleanup.unshift(async () => {
      await withClient((client) =>
        client.query(
          `delete from custom_field_values where entity_id = 'customers:customer_person_profile' and field_key = $1 and tenant_id = $2`,
          [profileFieldKey, organization.tenantId],
        ),
      ).catch(() => undefined)
      await apiRequestWithSelectedOrg(request, 'DELETE', '/api/entities/definitions', {
        token,
        selectedOrgId: organization.id,
        data: { entityId: 'customers:customer_person_profile', key: profileFieldKey },
      }).catch(() => undefined)
    })

    // 2. Create a CRM person with both encrypted national_id custom fields
    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: organization.id,
      data: {
        firstName: 'Jan',
        lastName: 'Nowak',
        displayName: `Jan Nowak ${suffix}`,
        primaryEmail: `jan.nowak.${suffix}@example.com`,
        customFields: {
          [fieldKey]: nationalIdValue,
          [profileFieldKey]: profileNationalIdValue,
        },
      },
    })
    expect(personRes.status(), 'POST /api/customers/people should succeed').toBe(201)
    const personBody = await readJsonSafe<{ id?: string; entityId?: string }>(personRes)
    const personId = personBody?.id ?? personBody?.entityId
    expect(personId).toBeTruthy()
    cleanup.unshift(async () => {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/people?id=${personId}`, {
        token,
        selectedOrgId: organization.id,
      }).catch(() => undefined)
    })

    // 3. Resolve by national_id (with spaces/lowercase to verify upper_alnum normalization)
    const resolveRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/resolve', {
      token,
      data: {
        organizationId: organization.id,
        identifiers: [{ kind: 'national_id', value: ` ${nationalIdValue.toLowerCase()} ` }],
      },
    })
    expect(resolveRes.status()).toBe(200)
    const resolved = await readJsonSafe<{
      subjects: Array<{ kind: string; id: string; matchedBy: Array<{ kind: string; moduleId: string }> }>
      scanIncomplete: boolean
    }>(resolveRes)
    expect(resolved?.scanIncomplete).toBe(false)
    const matched = resolved?.subjects.find((s) => s.kind === 'customers:person' && s.id === personId)
    expect(matched, 'Person must be resolved via encrypted national_id custom field').toBeTruthy()
    expect(matched?.matchedBy.some((m) => m.kind === 'national_id' && m.moduleId === 'entities')).toBe(true)

    // 3b. Resolve via the Customer Person profile custom field -> must map to customers:person, not profile kind
    const profileResolveRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/resolve', {
      token,
      data: {
        organizationId: organization.id,
        identifiers: [{ kind: 'national_id', value: ` ${profileNationalIdValue.toLowerCase()} ` }],
      },
    })
    expect(profileResolveRes.status()).toBe(200)
    const profileResolved = await readJsonSafe<{
      subjects: Array<{ kind: string; id: string; matchedBy: Array<{ kind: string; moduleId: string }> }>
      scanIncomplete: boolean
    }>(profileResolveRes)
    expect(profileResolved?.scanIncomplete).toBe(false)
    expect(
      profileResolved?.subjects.some((s) => s.kind === 'customers:person' && s.id === personId),
      'Customer Person profile custom field lookup must resolve to customers:person',
    ).toBe(true)
    expect(
      profileResolved?.subjects.some((s) => s.kind === 'customers:customer_person_profile'),
      'Lookup must not emit raw customers:customer_person_profile subject rows',
    ).toBe(false)

    // 4. Queue subject export and verify both entity and profile decrypted custom field values in archive
    const created = await createRun(request, token, {
      kind: 'subject',
      organizationId: organization.id,
      subjects: [{ kind: 'customers:person', id: personId! }],
      identifiers: [{ kind: 'national_id', value: nationalIdValue }],
      includeFiles: false,
    })
    expect(created.status).toBe(202)
    const runId = created.body?.runId
    expect(runId).toBeTruthy()
    cleanup.unshift(() => cleanupRun(request, token, runId!))

    const entries = await readRunArchive(request, token, runId!)
    const entityRows = readArchiveRows(entries, 'entities')
    expect(
      entityRows.some((row) => row.fieldKey === fieldKey && row.value === nationalIdValue && row.recordId === personId),
      'Archive must contain the decrypted customer_entity custom field value',
    ).toBe(true)
    expect(
      entityRows.some(
        (row) =>
          row.entityId === 'customers:customer_person_profile' &&
          row.fieldKey === profileFieldKey &&
          row.value === profileNationalIdValue,
      ),
      'Archive must contain the decrypted customer_person_profile custom field value (#12007)',
    ).toBe(true)

    // 5. Verify the injected GDPR subject identifier widget renders on both entity and person profile editors
    await login(page, 'superadmin')
    await page.context().addCookies([
      {
        name: 'om_selected_org',
        value: organization.id,
        url: new URL(page.url()).origin,
      },
    ])
    await page.goto('/backend/entities/system/customers%3Acustomer_entity', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('custom-field-privacy-identifier-widget').first()).toBeVisible()
    await expect(page.getByTestId('custom-field-privacy-identifier-widget').first()).toContainText('national_id')
    await page.goto('/backend/entities/system/customers%3Acustomer_person_profile', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('custom-field-privacy-identifier-widget').first()).toBeVisible()
    await expect(page.getByTestId('custom-field-privacy-identifier-widget').first()).toContainText('national_id')
  } finally {
    await removeFixtures(cleanup)
  }
})
