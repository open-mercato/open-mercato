import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import {
  apiRequestWithSelectedOrg,
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, getRunDetail, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'entities', 'attachments'],
}

test('TC-DXERASURE-014: unclassified custom entity blocks erasure fail-closed; classified subject_owned erases target while preserving control and foreign attachments', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, superToken)
    cleanup.unshift(org.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const entityId = `custom:gdpr_note_${suffix}`

    // Create an org-scoped admin user so POST /api/entities/entities writes strictly into org.id
    const roleName = `qa-dx14-role-${suffix}`
    const roleId = await createRoleFixture(request, superToken, { name: roleName, tenantId: org.tenantId })
    cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))
    await setRoleAclFeatures(request, superToken, {
      roleId,
      organizations: [org.id],
      features: [
        'entities.definitions.view',
        'entities.definitions.manage',
        'entities.records.view',
        'entities.records.manage',
        'customers.people.view',
        'customers.people.manage',
        'attachments.view',
        'attachments.manage',
      ],
    })
    const orgAdminEmail = `qa.dx14.${suffix}@example.com`
    const orgAdminPassword = `Aa1!${randomUUID()}`
    const orgAdminUserId = await createUserFixture(request, superToken, {
      email: orgAdminEmail,
      password: orgAdminPassword,
      organizationId: org.id,
      roles: [roleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, orgAdminUserId))
    const orgToken = await getAuthToken(request, orgAdminEmail, orgAdminPassword)

    // Create target & control CRM people in isolated org
    const targetPersonRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        firstName: 'Target',
        lastName: `Custom ${suffix}`,
        displayName: `Target Custom ${suffix}`,
        primaryEmail: `target.ce.${suffix}@example.com`,
      },
    })
    expect(targetPersonRes.status()).toBe(201)
    const targetPersonId = (await readJsonSafe<{ id?: string }>(targetPersonRes))?.id ?? ''
    expect(targetPersonId).toBeTruthy()
    cleanup.unshift(async () => {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/people?id=${targetPersonId}`, {
        token: superToken,
        selectedOrgId: org.id,
      }).catch(() => undefined)
    })

    const controlPersonRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        firstName: 'Control',
        lastName: `Custom ${suffix}`,
        displayName: `Control Custom ${suffix}`,
        primaryEmail: `control.ce.${suffix}@example.com`,
      },
    })
    expect(controlPersonRes.status()).toBe(201)
    const controlPersonId = (await readJsonSafe<{ id?: string }>(controlPersonRes))?.id ?? ''
    expect(controlPersonId).toBeTruthy()
    cleanup.unshift(async () => {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/people?id=${controlPersonId}`, {
        token: superToken,
        selectedOrgId: org.id,
      }).catch(() => undefined)
    })

    // Upload a foreign attachment owned by controlPerson to verify custom-entity erasure never deletes foreign UUIDs
    const partitionId = randomUUID()
    const partitionCode = `qa_dx14_${suffix}`
    await withClient((c) =>
      c.query(
        `insert into attachment_partitions
           (id, code, title, storage_driver, config_json, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
         values ($1, $2, 'QA DX14', 'local', '{}'::jsonb, false, false, $3, $4, now(), now())`,
        [partitionId, partitionCode, org.tenantId, org.id],
      ),
    )
    cleanup.unshift(() => withClient((c) => c.query('delete from attachment_partitions where id = $1', [partitionId])))
    const foreignAttachment = await uploadAttachmentFixture(request, superToken, {
      selectedOrgId: org.id,
      entityId: 'customers:customer_entity',
      partitionCode,
      recordId: controlPersonId,
      fileName: `control-only-${suffix}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from(`control-attachment-${suffix}`, 'utf8'),
    })
    cleanup.unshift(async () => {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${foreignAttachment.id}`, {
        token: superToken,
        selectedOrgId: org.id,
      }).catch(() => undefined)
    })

    // 1. Register an UNCLASSIFIED custom entity + definitions + target/control records
    const createEntityRes = await apiRequest(request, 'POST', '/api/entities/entities', {
      token: orgToken,
      data: {
        entityId,
        label: `GDPR Custom Note ${suffix}`,
        accessRestricted: false,
      },
    })
    expect(createEntityRes.status()).toBe(200)
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from custom_entities_storage where entity_type = $1 and tenant_id = $2', [entityId, org.tenantId])
        await c.query('delete from custom_field_values where entity_id = $1 and tenant_id = $2', [entityId, org.tenantId])
        await c.query('delete from custom_field_defs where entity_id = $1 and tenant_id = $2', [entityId, org.tenantId])
        await c.query('delete from custom_entities where entity_id = $1 and tenant_id = $2', [entityId, org.tenantId])
      }),
    )

    const saveDefsRes = await apiRequest(request, 'POST', '/api/entities/definitions.batch', {
      token: orgToken,
      data: {
        entityId,
        definitions: [
          {
            key: 'person_id',
            kind: 'relation',
            configJson: { label: 'Person', relatedEntityId: 'customers:customer_entity', multi: false, formEditable: true },
          },
          {
            key: 'note',
            kind: 'text',
            configJson: { label: 'Note', formEditable: true },
          },
          {
            key: 'file_ref',
            kind: 'attachment',
            configJson: { label: 'Attachment', formEditable: true },
          },
        ],
      },
    })
    expect(saveDefsRes.status()).toBe(200)

    const targetRecordId = randomUUID()
    const controlRecordId = randomUUID()
    const createTargetRecRes = await apiRequest(request, 'POST', '/api/entities/records', {
      token: orgToken,
      data: {
        entityId,
        recordId: targetRecordId,
        values: {
          person_id: targetPersonId,
          note: `Target private note ${suffix}`,
          // Plant controlPerson's attachment UUID in target's doc -> MUST NOT be deleted
          file_ref: foreignAttachment.id,
        },
      },
    })
    expect(createTargetRecRes.status()).toBe(200)

    const createControlRecRes = await apiRequest(request, 'POST', '/api/entities/records', {
      token: orgToken,
      data: {
        entityId,
        recordId: controlRecordId,
        values: {
          person_id: controlPersonId,
          note: `Control preserved note ${suffix}`,
        },
      },
    })
    expect(createControlRecRes.status()).toBe(200)

    // 2. Unclassified custom entity MUST block destructive erasure preview fail-closed (coverage_unknown)
    const blockedPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: superToken,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: targetPersonId }] },
      },
    })
    expect(blockedPreviewRes.status()).toBe(200)
    const blockedPreview = await readJsonSafe<{
      canApply: boolean
      blockers: Array<{ table: string; reason: string; detailKey?: string; canFallbackAnonymize: boolean }>
    }>(blockedPreviewRes)
    expect(blockedPreview?.canApply).toBe(false)
    expect(blockedPreview?.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'custom_entities_storage',
          reason: 'coverage_unknown',
          detailKey: 'entities.privacy.customEntities.unclassified',
          canFallbackAnonymize: false,
        }),
      ]),
    )

    // 3. Invalid privacyPolicy (free-text ownerFieldKey) is rejected with HTTP 400
    const invalidPolicyRes = await apiRequest(request, 'POST', '/api/entities/entities', {
      token: orgToken,
      data: {
        entityId,
        label: `GDPR Custom Note ${suffix}`,
        privacyPolicy: {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'note',
          eraseMode: 'hard_delete',
        },
      },
    })
    expect(invalidPolicyRes.status()).toBe(400)

    // 4. Classify the custom entity as subject_owned (hard_delete) and verify GET readback
    const validPolicy = {
      classification: 'subject_owned',
      ownerSubjectKind: 'customers:person',
      ownerFieldKey: 'person_id',
      eraseMode: 'hard_delete',
      exportFieldKeys: ['note'],
      gdprReturnFieldKeys: ['note'],
    }
    const classifyRes = await apiRequest(request, 'POST', '/api/entities/entities', {
      token: orgToken,
      data: {
        entityId,
        label: `GDPR Custom Note ${suffix}`,
        privacyPolicy: validPolicy,
      },
    })
    expect(classifyRes.status()).toBe(200)
    const classifyBody = await readJsonSafe<{ item?: { privacyPolicy?: Record<string, unknown> } }>(classifyRes)
    expect(classifyBody?.item?.privacyPolicy).toEqual(validPolicy)

    // 5. Classified preview now allows apply, plans deleting 1 custom entity record, and queues 0 foreign files
    const readyPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: superToken,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: targetPersonId }] },
      },
    })
    expect(readyPreviewRes.status()).toBe(200)
    const readyPreview = await readJsonSafe<{
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      classes: Array<{ classId: string; deleted: number; filesToDelete: number }>
      blockers: unknown[]
    }>(readyPreviewRes)
    expect(readyPreview?.canApply).toBe(true)
    expect(readyPreview?.blockers).toEqual([])
    expect(readyPreview?.classes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ classId: 'entities.custom_entity_records', deleted: 1, filesToDelete: 0 }),
      ]),
    )

    // 6. Execute erasure live and drain the worker queue
    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token: superToken,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: targetPersonId }] },
        planHash: readyPreview!.planHash,
        confirmationText: readyPreview!.confirmationPhrase,
        reasonCode: 'dsr_art17_request',
        ticketRef: `CE-${suffix}`,
      },
    })
    expect(submitRes.status()).toBe(202)
    const { runId } = (await readJsonSafe<{ runId: string }>(submitRes))!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [runId])
        await c.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')
    const detail = await getRunDetail(request, superToken, runId)
    expect(detail.body?.run.status).toBe('completed')

    // 7. Verify target custom entity record is deleted while control record AND control's foreign attachment survive!
    await withClient(async (c) => {
      const targetRow = await c.query(
        'select id from custom_entities_storage where entity_type = $1 and entity_id = $2 and tenant_id = $3',
        [entityId, targetRecordId, org.tenantId],
      )
      expect(targetRow.rows).toHaveLength(0)

      const controlRow = await c.query(
        'select id, doc from custom_entities_storage where entity_type = $1 and entity_id = $2 and tenant_id = $3',
        [entityId, controlRecordId, org.tenantId],
      )
      expect(controlRow.rows).toHaveLength(1)
      expect(JSON.stringify(controlRow.rows[0]?.doc)).toContain(`Control preserved note ${suffix}`)

      const foreignAttRow = await c.query('select id from attachments where id = $1', [foreignAttachment.id])
      expect(foreignAttRow.rows).toHaveLength(1)
    })

    // Also verify via HTTP records list that only controlRecord remains
    const listAfterRes = await apiRequest(
      request,
      'GET',
      `/api/entities/records?entityId=${encodeURIComponent(entityId)}`,
      { token: orgToken },
    )
    expect(listAfterRes.status()).toBe(200)
    const listAfter = await readJsonSafe<{ items?: Array<{ id?: string }> }>(listAfterRes)
    expect(listAfter?.items?.map((item) => item.id)).toEqual([controlRecordId])
  } finally {
    await removeFixtures(cleanup)
  }
})
