import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { isCustomEntityDocumentCiphertext } from '@open-mercato/shared/lib/encryption/customEntityDoc'
import { cleanupRun, createExportOrganization, createRun, createScopedUser, readArchiveRows, readRunArchive, removeFixtures } from './helpers/dataExit'

export const integrationMeta = { dependsOnModules: ['entities'] }

for (const mode of ['encrypted', 'plain'] as const) {
  test(`TC-DATAEXIT-006: exports an encrypted custom field document in ${mode} mode`, async ({ request }) => {
    expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
    const superToken = await getAuthToken(request, 'superadmin')
    const organization = await createExportOrganization(request, superToken)
    const cleanup: Array<() => Promise<unknown>> = [organization.remove]
    try {
      const fixtureId = randomUUID().replaceAll('-', '')
      const ownerToken = await createScopedUser(request, superToken, organization,
        ['entities.definitions.view', 'entities.definitions.manage', 'entities.records.view', 'entities.records.manage'],
        cleanup,
      )
      const entityId = `qa_exit_${fixtureId}:record`
      const recordId = randomUUID()
      const plaintext = `private-${randomUUID()}`
      const publicLabel = `public-${randomUUID()}`

      const definition = await apiRequest(request, 'POST', '/api/entities/entities', {
        token: ownerToken,
        data: { entityId, label: 'Data Exit QA Entity' },
      })
      expect(definition.status()).toBe(200)
      cleanup.unshift(async () => {
        const response = await apiRequest(request, 'DELETE', '/api/entities/entities', { token: ownerToken, data: { entityId } })
        expect(response.ok()).toBeTruthy()
      })
      const field = await apiRequest(request, 'POST', '/api/entities/definitions.batch', {
        token: ownerToken,
        data: { entityId, definitions: [
          { key: 'private_label', kind: 'text', configJson: { label: 'Sensitive label', encrypted: true } },
          { key: 'public_label', kind: 'text', configJson: { label: 'Public label' } },
        ] },
      })
      expect(field.status()).toBe(200)
      const classify = await apiRequest(request, 'POST', '/api/entities/entities', {
        token: ownerToken,
        data: {
          entityId,
          label: 'Data Exit QA Entity',
          privacyPolicy: { classification: 'no_personal_data', gdprReturnFieldKeys: ['private_label', 'public_label'] },
        },
      })
      expect(classify.status()).toBe(200)
      const record = await apiRequest(request, 'POST', '/api/entities/records', {
        token: ownerToken,
        data: { entityId, recordId, values: { private_label: plaintext, public_label: publicLabel } },
      })
      expect(record.status()).toBe(200)
      cleanup.unshift(async () => {
        const params = new URLSearchParams({ entityId, recordId })
        const response = await apiRequest(request, 'DELETE', `/api/entities/records?${params}`, { token: ownerToken })
        expect(response.ok()).toBeTruthy()
        await withClient((client) =>
          client.query(
            'delete from custom_entities_storage where entity_type = $1 and entity_id = $2 and organization_id = $3',
            [entityId, recordId, organization.id],
          ),
        )
      })
      const stored = await withClient((client) => client.query<{ doc: Record<string, unknown> }>(
        'select doc from custom_entities_storage where entity_type = $1 and entity_id = $2 and organization_id = $3',
        [entityId, recordId, organization.id],
      ))
      const storedValue = stored.rows[0]?.doc.private_label
      expect(typeof storedValue === 'string' && isCustomEntityDocumentCiphertext(storedValue)).toBe(true)
      const valueId = randomUUID()
      await withClient((client) => client.query(
        `insert into custom_field_values (id, entity_id, record_id, organization_id, tenant_id, field_key, value_text, created_at)
         values ($1, $2, $3, $4, $5, 'private_label', $6, now())`,
        [valueId, entityId, recordId, organization.id, organization.tenantId, storedValue],
      ))
      cleanup.unshift(() => withClient((client) => client.query('delete from custom_field_values where id = $1', [valueId])))

      const created = await createRun(request, superToken, { organizationId: organization.id, mode, includeFiles: false, moduleIds: ['entities'] })
      const runId = created.body?.runId
      if (runId) cleanup.unshift(() => cleanupRun(request, superToken, runId))
      expect(created.status).toBe(202)
      if (!runId) throw new Error('[internal] Expected a data exit run ID')
      const entries = await readRunArchive(request, superToken, runId)
      const rows = readArchiveRows(entries, 'entities')
      const expected = mode === 'encrypted' ? storedValue : plaintext
      expect(rows.find((row) => row.entity_id === recordId)).toMatchObject({
        doc: { private_label: expected, public_label: publicLabel },
      })
      expect(rows.find((row) => row.id === valueId)).toMatchObject({ value_text: expected })
    } finally {
      await removeFixtures(cleanup)
    }
  })
}
