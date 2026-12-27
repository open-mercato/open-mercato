import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupOwned,
  createPerson,
  exec,
  listOwnedRows,
  loadPreview,
  mergeBody,
  postMerge,
  sqlRows,
  type OwnedRecord,
} from './helpers/entityMerge'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'audit_logs'] }

const ENCRYPTED_PATTERN = /:v1$/

test.describe('TC-CRM-ENTITY-MERGE-ENCRYPTED: merge with tenant encryption on', () => {
  test('chosen encrypted values are readable on the survivor, email shares dedupe, and logs hold no plaintext', async ({ request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId, userId } = getTokenScope(token)
    const stamp = randomUUID().replace(/-/g, '').slice(0, 12)
    const owned: OwnedRecord[] = []
    const shareIds: string[] = []
    try {
      const leftEmail = `enc.left.${stamp}@example.com`
      const rightEmail = `enc.right.${stamp}@example.com`
      const leftId = await createPerson(request, token, stamp, 'Left', owned, { primaryEmail: leftEmail, displayName: `Enc Left ${stamp}`, jobTitle: `Left job ${stamp}` })
      const rightId = await createPerson(request, token, stamp, 'Right', owned, { primaryEmail: rightEmail, displayName: `Enc Right ${stamp}`, jobTitle: `Right job ${stamp}` })

      const [raw] = await sqlRows<{ display_name: string; primary_email: string }>('select display_name, primary_email from customer_entities where id = $1', [leftId])
      test.skip(!ENCRYPTED_PATTERN.test(raw.display_name), 'tenant encryption is not enabled for this tenant/app, so there is nothing encrypted to merge')
      expect(raw.display_name, 'display name is stored encrypted').not.toContain(stamp)
      expect(raw.primary_email, 'primary email is stored encrypted').not.toContain(stamp)

      const sharedOwner = randomUUID()
      for (const [personId, owner] of [[leftId, sharedOwner], [rightId, sharedOwner], [rightId, randomUUID()]] as const) {
        const id = randomUUID()
        shareIds.push(id)
        await exec(`insert into customer_email_conversation_shares (id, organization_id, tenant_id, person_entity_id, owner_user_id, shared_by_user_id, created_at, updated_at) values ($1,$2,$3,$4,$5,$6,now(),now())`,
          [id, organizationId, tenantId, personId, owner, userId])
      }

      const preview = await loadPreview(request, token, 'people', leftId, rightId)
      expect(preview.right.fields.displayName, 'preview decrypts the right record').toBe(`Enc Right ${stamp}`)
      const mergedAfter = new Date(Date.now() - 1_000).toISOString()
      const response = await postMerge(request, token, 'people', mergeBody(preview, {
        values: { ...preview.left.fields, displayName: preview.right.fields.displayName, primaryEmail: preview.right.fields.primaryEmail, jobTitle: preview.right.fields.jobTitle },
      }))
      expect(response.status(), await response.text()).toBe(200)

      const [survivor] = await listOwnedRows<Record<string, unknown>>(request, token, 'people', leftId)
      expect(survivor.display_name).toBe(`Enc Right ${stamp}`)
      expect(survivor.primary_email).toBe(rightEmail)
      expect(survivor.job_title).toBe(`Right job ${stamp}`)
      const [rawAfter] = await sqlRows<{ display_name: string; primary_email: string }>('select display_name, primary_email from customer_entities where id = $1', [leftId])
      expect(rawAfter.display_name, 'the chosen value is re-encrypted at rest').toMatch(ENCRYPTED_PATTERN)
      expect(rawAfter.primary_email).toMatch(ENCRYPTED_PATTERN)

      const shares = await sqlRows<{ owner_user_id: string }>('select owner_user_id from customer_email_conversation_shares where person_entity_id = $1 and deleted_at is null', [leftId])
      expect(shares, 'the shared owner is deduped, the source-only owner moves').toHaveLength(2)
      expect(shares.filter((row) => row.owner_user_id === sharedOwner)).toHaveLength(1)

      const logs = await sqlRows<{ blob: string }>(
        `select concat_ws(' ', command_payload::text, snapshot_before::text, snapshot_after::text, changes_json::text, context_json::text, action_label) as blob
         from action_logs where resource_id = any($1::text[]) and created_at >= $2::timestamptz`, [[leftId, rightId], mergedAfter]).catch(async () =>
        sqlRows<{ blob: string }>(
          `select concat_ws(' ', command_payload::text, snapshot_before::text, snapshot_after::text, changes_json::text, context_json::text, action_label) as blob
           from action_logs where resource_id = any($1::uuid[]) and created_at >= $2::timestamptz`, [[leftId, rightId], mergedAfter]))
      expect(logs.length, 'the merge writes action-log entries').toBeGreaterThan(0)
      for (const log of logs) {
        for (const secret of [stamp, leftEmail, rightEmail]) expect(log.blob, 'action logs never hold plaintext of encrypted fields').not.toContain(secret)
      }
    } finally {
      await exec('delete from customer_email_conversation_shares where id = any($1::uuid[])', [shareIds])
      await cleanupOwned(request, token, owned)
    }
  })
})
