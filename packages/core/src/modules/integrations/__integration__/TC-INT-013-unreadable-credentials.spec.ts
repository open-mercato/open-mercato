import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient, type IntegrationDbClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'

export const integrationMeta = { dependsOnModules: ['integrations', 'gateway_stripe'] }

const INTEGRATION_ID = 'gateway_stripe'
const ENCRYPTED_CREDENTIALS_BLOB_KEY = '__om_encrypted_credentials_blob_v1'
const MASKED_SECRET_VALUE = '__om_secret_unchanged__'

type Scope = { organizationId: string; tenantId: string }

type StoredRow = { id: string; credentials: string; updated_at: string }

type CredentialsResponse = {
  credentials: Record<string, unknown>
  secretFieldsConfigured?: Record<string, boolean>
  storedCredentialsUnreadable: boolean
  storedCredentialsUnreadableReason?: string
}

type ListResponse = { items: Array<{ id: string; credentialsStatus?: string; hasCredentials: boolean }> }

type DetailResponse = { credentialsStatus?: string; hasCredentials: boolean }

function sealUnderForeignKey(credentials: Record<string, unknown>): Record<string, string> {
  const sealed = encryptWithAesGcm(JSON.stringify(credentials), generateDek()).value
  if (!sealed) throw new Error('[internal] Sealing the fixture credentials failed')
  return { [ENCRYPTED_CREDENTIALS_BLOB_KEY]: sealed }
}

async function readStoredRows(client: IntegrationDbClient, scope: Scope): Promise<StoredRow[]> {
  const { rows } = await client.query<StoredRow>(
    `select id, credentials::text as credentials, to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') as updated_at
       from integration_credentials
      where integration_id = $1 and organization_id = $2 and tenant_id = $3 and user_id is null
      order by id`,
    [INTEGRATION_ID, scope.organizationId, scope.tenantId],
  )
  return rows
}

async function getCredentials(request: APIRequestContext, token: string): Promise<CredentialsResponse> {
  const response = await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}/credentials`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<CredentialsResponse>(response)
  if (!body) throw new Error('[internal] Credentials response was not JSON')
  return body
}

async function getStatuses(request: APIRequestContext, token: string): Promise<{ list?: string; detail?: string }> {
  const listResponse = await apiRequest(request, 'GET', '/api/integrations?pageSize=100', { token })
  expect(listResponse.status()).toBe(200)
  const list = await readJsonSafe<ListResponse>(listResponse)
  const listItem = list?.items.find((item) => item.id === INTEGRATION_ID)
  expect(listItem).toBeTruthy()
  const detailResponse = await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}`, { token })
  expect(detailResponse.status()).toBe(200)
  const detail = await readJsonSafe<DetailResponse>(detailResponse)
  return { list: listItem?.credentialsStatus, detail: detail?.credentialsStatus }
}

test.describe('TC-INT-013: credentials no available key opens', () => {
  test('reports the unreadable blob, refuses partial writes without touching it, and recovers on full replacement', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenContext(token)
    expect(scope.organizationId).toBeTruthy()
    expect(scope.tenantId).toBeTruthy()

    const originalRows = await withClient(async (client) => {
      const { rows } = await client.query<{ row: Record<string, unknown> }>(
        `select to_jsonb(c) as row from integration_credentials c
          where integration_id = $1 and organization_id = $2 and tenant_id = $3`,
        [INTEGRATION_ID, scope.organizationId, scope.tenantId],
      )
      return rows.map((entry) => entry.row)
    })

    const lostSecret = `sk_test_lost_${randomUUID()}`
    try {
      const seeded = await withClient(async (client) => {
        await client.query(
          'delete from integration_credentials where integration_id = $1 and organization_id = $2 and tenant_id = $3',
          [INTEGRATION_ID, scope.organizationId, scope.tenantId],
        )
        await client.query(
          `insert into integration_credentials (id, integration_id, credentials, organization_id, tenant_id, user_id, created_at, updated_at)
           values ($1, $2, $3::jsonb, $4, $5, null, now(), now() - interval '1 minute')`,
          [
            randomUUID(),
            INTEGRATION_ID,
            JSON.stringify(sealUnderForeignKey({ publishableKey: 'pk_test_lost', secretKey: lostSecret, webhookSecret: 'whsec_lost' })),
            scope.organizationId,
            scope.tenantId,
          ],
        )
        return readStoredRows(client, scope)
      })
      expect(seeded).toHaveLength(1)

      const unreadable = await getCredentials(request, token)
      expect(unreadable.storedCredentialsUnreadable).toBe(true)
      expect(unreadable.storedCredentialsUnreadableReason).toBe('undecryptable')
      expect(Object.values(unreadable.credentials).filter((value) => value !== '' && value != null)).toEqual([])
      expect(JSON.stringify(unreadable)).not.toContain(lostSecret)

      expect(await getStatuses(request, token)).toEqual({ list: 'unreadable', detail: 'unreadable' })

      const partialPayloads: Array<Record<string, unknown>> = [
        { credentials: { publishableKey: 'pk_test_new', secretKey: MASKED_SECRET_VALUE, webhookSecret: 'whsec_new' } },
        { credentials: { publishableKey: 'pk_test_new' }, unchangedSecretFields: ['secretKey', 'webhookSecret'] },
        { credentials: { publishableKey: 'pk_test_new', secretKey: 'sk_test_new' } },
        { credentials: { publishableKey: 'pk_test_new', secretKey: 'sk_test_new', webhookSecret: '   ' } },
        { credentials: { publishableKey: 'pk_test_new', secretKey: true, webhookSecret: 'whsec_new' } },
        { credentials: { publishableKey: 'pk_test_new', secretKey: 123, webhookSecret: 'whsec_new' } },
        { credentials: {} },
      ]
      for (const payload of partialPayloads) {
        const response = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, { token, data: payload })
        const body = await readJsonSafe<{ code?: string }>(response)
        expect({ payload, status: response.status(), code: body?.code }).toEqual({
          payload,
          status: 409,
          code: 'CREDENTIALS_UNDECRYPTABLE',
        })
        expect(await withClient((client) => readStoredRows(client, scope))).toEqual(seeded)
      }

      const stillUnreadable = await getCredentials(request, token)
      expect(stillUnreadable.storedCredentialsUnreadableReason).toBe('undecryptable')

      const replacementSecret = `sk_test_new_${randomUUID()}`
      const replaced = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, {
        token,
        data: { credentials: { publishableKey: 'pk_test_new', secretKey: replacementSecret, webhookSecret: 'whsec_new' } },
      })
      expect(replaced.status()).toBe(200)

      const recovered = await getCredentials(request, token)
      expect(recovered.storedCredentialsUnreadable).toBe(false)
      expect(recovered.storedCredentialsUnreadableReason).toBeUndefined()
      expect(recovered.credentials).toEqual({
        publishableKey: 'pk_test_new',
        secretKey: MASKED_SECRET_VALUE,
        webhookSecret: MASKED_SECRET_VALUE,
      })
      expect(recovered.secretFieldsConfigured).toEqual({ secretKey: true, webhookSecret: true })
      expect(JSON.stringify(recovered)).not.toContain(replacementSecret)

      expect(await getStatuses(request, token)).toEqual({ list: undefined, detail: undefined })

      const afterRecovery = await withClient((client) => readStoredRows(client, scope))
      expect(afterRecovery).toHaveLength(1)
      expect(afterRecovery[0].credentials).not.toBe(seeded[0].credentials)
      expect(afterRecovery[0].credentials).not.toContain(replacementSecret)
    } finally {
      await withClient(async (client) => {
        await client.query('begin')
        try {
          await client.query(
            'delete from integration_credentials where integration_id = $1 and organization_id = $2 and tenant_id = $3',
            [INTEGRATION_ID, scope.organizationId, scope.tenantId],
          )
          if (originalRows.length > 0) {
            await client.query(
              'insert into integration_credentials select * from jsonb_populate_recordset(null::integration_credentials, $1::jsonb)',
              [JSON.stringify(originalRows)],
            )
          }
          await client.query('commit')
        } catch (error) {
          await client.query('rollback')
          throw error
        }
      })
    }
  })
})
