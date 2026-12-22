import { createHash, createHmac, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import {
  apiRequestWithSelectedOrg,
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  portalCookieHeaders,
  portalLogin,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  AUTOSAVE_MIN_INTERVAL_MS,
  buildMinimalFormSchema,
  portalCall,
  uniqueClientIp,
} from '@open-mercato/core/helpers/integration/formsFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createExportOrganization } from './helpers/dataExit'

export type SeededModuleRecord = {
  moduleId: string
  classIds: string[]
  expectedExportSections: string[]
  writePath: 'api' | 'sql_fallback'
  note?: string
}

export type TandemSubjectIdentity = {
  marker: string
  email: string
  phone: string
  nationalId: string
  personId: string
  addressId: string
  commentId: string
  activityId: string
  portalUserId: string
  portalPassword: string
  portalSession: PortalSession
  staffUserId: string
  staffRoleId: string
  staffPassword: string
  staffToken: string
  teamMemberId: string
  personAttachmentId: string
  personAttachmentBytes: Buffer
}

export type TandemControlBundle = {
  identity: TandemSubjectIdentity
  orderId: string
  invoiceId: string
  warrantyClaimId: string
  examplePriorityId: string
  messageId: string
}

export type OfficialModulesRegistryStatus = {
  submoduleInstalled: boolean
  installed: string[]
  activated: string[]
}

export type DisposableS3Emulator = {
  bucket: string
  endpoint: string
  putFixtureObject: (key: string, body: Buffer, contentType?: string) => void
  hasObject: (key: string) => boolean
  getObject: (key: string) => Buffer | null
  wasDeleted: (key: string) => boolean
  listKeys: () => string[]
  close: () => Promise<void>
}

export type TandemFixtureBundle = {
  org: { id: string; name: string; tenantId: string; remove: () => Promise<unknown> }
  enabledModules: string[]
  officialModulesRegistry: OfficialModulesRegistryStatus
  s3Emulator: DisposableS3Emulator | null
  target: TandemSubjectIdentity
  control: TandemControlBundle
  seededModules: SeededModuleRecord[]
  customFieldKey: string
  partitionCode: string
  s3PartitionCode?: string
  ids: {
    commercialOrderId: string
    commercialInvoiceId: string
    commercialOrderNoteId: string
    quoteId: string
    quoteAttachmentId: string
    quoteAttachmentBytes: Buffer
    targetS3AttachmentId?: string
    targetS3AttachmentBytes?: Buffer
    targetS3AttachmentKey?: string
    controlS3AttachmentId?: string
    controlS3AttachmentBytes?: Buffer
    controlS3AttachmentKey?: string
    checkoutLinkId?: string
    checkoutTransactionId?: string
    cartId?: string
    formId?: string
    formDistributionId?: string
    formInvitationId?: string
    formSubmissionId?: string
    formPublicAccessToken?: string
    formPublicLastRevisionId?: string
    formPortalSubmissionId?: string
    controlFormInvitationId?: string
    controlFormSubmissionId?: string
    controlFormPortalSubmissionId?: string
    internalMessageId?: string
    externalMessageId?: string
    channelId?: string
    phoneCallId?: string
    workflowInstanceId?: string
    aiConversationId?: string
    staffAddressId?: string
    staffCommentId?: string
    staffLeaveRequestId?: string
    plannerRuleId?: string
    notificationId?: string
    warrantyClaimId?: string
    warrantyRegistrationId?: string
    inboxEmailId?: string
    examplePriorityId?: string
    deviceId?: string
    perspectiveId?: string
    pushDeliveryId?: string
    customerGroupId?: string
    customerGroupMembershipId?: string
    documentId?: string
    documentLinkId?: string
    documentShareId?: string
    promotionId?: string
    promotionCodeId?: string
    privacyRequestId?: string
    ssoConfigId?: string
    ssoIdentityId?: string
    ssoRoleGrantId?: string
    ssoDeactivationId?: string
    ssoScimLogId?: string
    controlSsoIdentityId?: string
    controlMfaEnrolled?: boolean
    agentProcessInstanceId?: string
    agentWorkflowInstanceId?: string
    agentRunId?: string
    agentProposalId?: string
    agentCorrectionId?: string
    agentRunArtifactId?: string
    agentContextBundleId?: string
    agentRunArtifactS3Key?: string
    agentTraceArtifactS3Key?: string
    agentTraceContentS3Key?: string
    agentDelegationGrantId?: string
    controlAgentProcessInstanceId?: string
    controlAgentRunId?: string
    controlAgentRunArtifactId?: string
    controlAgentRunArtifactS3Key?: string
    controlAgentDelegationGrantId?: string
    marketingConsentId?: string
    marketingConsentEventId?: string
    marketingContactPrefId?: string
    marketingProductWatchId?: string
    marketingScoreEntryId?: string
    marketingReferralCodeId?: string
    marketingReferralRedemptionId?: string
    marketingSurveyPromptId?: string
    marketingMessageSendId?: string
    marketingMessageSendEventId?: string
    controlMarketingPrefId?: string
    controlMarketingWatchId?: string
    controlMarketingSendId?: string
    controlMarketingConsentId?: string
  }
  cleanup: Array<() => Promise<unknown>>
}

export const TANDEM_STAFF_FEATURES = [
  'auth.profile.view',
  'auth.profile.manage',
  'auth.sidebar.manage',
  'example.view',
  'example.todos.view',
  'example.todos.manage',
  'ai_assistant.view',
  'dashboards.view',
  'dashboards.configure',
  'devices.view',
  'devices.manage',
  'perspectives.use',
  'messages.view',
  'messages.compose',
  'notifications.view',
  'notifications.manage_preferences',
  'documents.view',
  'guided_tours.view',
  'workflows.definitions.view',
  'workflows.instances.create',
  'record_locks.view',
  'customers.people.view',
  'communication_channels.view',
  'communication_channels.connect_user_channel',
  'inbox_ops.proposals.manage',
  'security.profile.view',
  'security.mfa.manage',
] as const

export const OPTIONAL_CLOSURE_MODULES = [
  'sso',
  'security',
  'agent_orchestrator',
  'agent_examples',
  'storage_s3',
  'backups',
] as const

/**
 * Modules whose privacy classes are either post-erase infrastructure,
 * indirect owner-delegated stubs, or retained records without subject export.
 */
export const NON_SEEDED_PRIVACY_CLASS_IDS = new Set([
  'attachments.files',
  'audit_logs.action_logs',
  'query_index.entity_indexes',
  'search.indexes',
  'payment_gateways.transactions',
  'shipping_carriers.shipments',
  'catalog.staff_attribution',
  'progress.staff_attribution',
  'wms.staff_attribution',
  'workflows.staff_attribution',
  'scheduler.staff_attribution',
  'sso.staff_attribution',
  'documents.staff_attribution',
  'customer_groups.credit_retention',
  'customer_groups.purchase_approvals',
  'data_exit.requests',
])

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function decodeBase32(encoded: string): Buffer {
  const clean = encoded.toUpperCase().replace(/[^A-Z2-7]/g, '')
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch)
    if (idx === -1) continue
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

export function generateTotpCode(secretBase32: string, timestampMs = Date.now()): string {
  const key = decodeBase32(secretBase32)
  const counter = Math.floor(timestampMs / 1000 / 30)
  const counterBuf = Buffer.alloc(8)
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0)
  counterBuf.writeUInt32BE(counter >>> 0, 4)
  const hmac = createHmac('sha1', key).update(counterBuf).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1_000_000
  return String(code).padStart(6, '0')
}

function findRepoRoot(): string | null {
  const startDirs = [process.cwd()]
  try {
    startDirs.unshift(dirname(fileURLToPath(import.meta.url)))
  } catch {
    // Fallback to process.cwd()
  }
  for (const startDir of startDirs) {
    let current = resolve(startDir)
    for (let i = 0; i < 10; i += 1) {
      if (existsSync(resolve(current, 'official-modules.json'))) return current
      const parent = resolve(current, '..')
      if (parent === current) break
      current = parent
    }
  }
  return null
}

export function inspectOfficialModulesRegistry(): OfficialModulesRegistryStatus {
  const repoRoot = findRepoRoot()
  if (!repoRoot) return { submoduleInstalled: false, installed: [], activated: [] }
  const manifestPath = resolve(repoRoot, 'official-modules.json')
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    path?: string
    activated?: string[]
  }
  const localPath = resolve(repoRoot, 'official-modules.local.json')
  const local = existsSync(localPath)
    ? JSON.parse(readFileSync(localPath, 'utf8')) as { activated?: string[] }
    : {}
  const suffixes = [...new Set([...(raw.activated ?? []), ...(local.activated ?? [])].map((suffix) => suffix.trim()).filter(Boolean))]
  const submodulePath = resolve(repoRoot, raw.path ?? 'external/official-modules')
  const submoduleInstalled = existsSync(resolve(submodulePath, 'package.json'))
  return {
    submoduleInstalled,
    installed: suffixes
      .filter((suffix) => existsSync(resolve(submodulePath, 'packages', suffix, 'package.json')))
      .map((suffix) => suffix.replaceAll('-', '_')),
    activated: suffixes.map((suffix) => suffix.replaceAll('-', '_')),
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function decodeAwsChunkedBody(raw: Buffer): Buffer {
  const chunks: Buffer[] = []
  let offset = 0
  while (offset < raw.length) {
    const lineEnd = raw.indexOf('\r\n', offset)
    if (lineEnd === -1) break
    const headerLine = raw.subarray(offset, lineEnd).toString('ascii')
    const semiIdx = headerLine.indexOf(';')
    const sizeHex = (semiIdx === -1 ? headerLine : headerLine.slice(0, semiIdx)).trim()
    const chunkSize = Number.parseInt(sizeHex, 16)
    if (!Number.isFinite(chunkSize) || chunkSize < 0) break
    offset = lineEnd + 2
    if (chunkSize === 0) break
    chunks.push(raw.subarray(offset, offset + chunkSize))
    offset += chunkSize + 2
  }
  return Buffer.concat(chunks)
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks)
  const amzSha = String(req.headers['x-amz-content-sha256'] ?? '')
  const contentEncoding = String(req.headers['content-encoding'] ?? '')
  if (amzSha.startsWith('STREAMING-') || contentEncoding.includes('aws-chunked')) {
    return decodeAwsChunkedBody(raw)
  }
  return raw
}

export async function startDisposableS3Emulator(bucket: string): Promise<DisposableS3Emulator> {
  type StoredEntry = { body: Buffer; contentType: string; etag: string; lastModified: Date }
  const objects = new Map<string, StoredEntry>()
  const deletedKeys = new Set<string>()

  const makeEntry = (body: Buffer, contentType = 'application/octet-stream'): StoredEntry => ({
    body: Buffer.from(body),
    contentType,
    etag: `"${createHash('md5').update(body).digest('hex')}"`,
    lastModified: new Date(),
  })

  const sendXml = (res: ServerResponse, status: number, xml: string) => {
    const payload = Buffer.from(xml, 'utf8')
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': String(payload.length),
    })
    res.end(payload)
  }

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const segments = url.pathname.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment))
      const reqBucket = segments[0] ?? ''
      const key = segments.slice(1).join('/')

      if (reqBucket !== bucket) {
        sendXml(
          res,
          404,
          `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchBucket</Code><Message>Bucket not found</Message></Error>`,
        )
        return
      }

      if (!key) {
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Length': '0' })
          res.end()
          return
        }
        if (req.method === 'GET' && url.searchParams.has('uploads')) {
          sendXml(
            res,
            200,
            `<?xml version="1.0" encoding="UTF-8"?><ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${escapeXml(bucket)}</Bucket><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>`,
          )
          return
        }
        if (req.method === 'GET') {
          const prefix = url.searchParams.get('prefix') ?? ''
          const maxKeys = Math.max(1, Number.parseInt(url.searchParams.get('max-keys') ?? '1000', 10) || 1000)
          const matching = [...objects.entries()]
            .filter(([objKey]) => !prefix || objKey.startsWith(prefix))
            .sort(([a], [b]) => a.localeCompare(b))
            .slice(0, maxKeys)
          const contentsXml = matching
            .map(
              ([objKey, entry]) =>
                `<Contents><Key>${escapeXml(objKey)}</Key><LastModified>${entry.lastModified.toISOString()}</LastModified><ETag>${escapeXml(entry.etag)}</ETag><Size>${entry.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
            )
            .join('')
          sendXml(
            res,
            200,
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${escapeXml(bucket)}</Name><KeyCount>${matching.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>false</IsTruncated>${contentsXml}</ListBucketResult>`,
          )
          return
        }
        res.writeHead(405)
        res.end()
        return
      }

      if (req.method === 'PUT') {
        const body = await readRequestBody(req)
        if (req.headers['if-none-match'] === '*' && objects.has(key)) {
          sendXml(
            res,
            412,
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code><Message>Object already exists</Message></Error>`,
          )
          return
        }
        const entry = makeEntry(body, String(req.headers['content-type'] ?? 'application/octet-stream'))
        objects.set(key, entry)
        deletedKeys.delete(key)
        res.writeHead(200, { ETag: entry.etag, 'Content-Length': '0' })
        res.end()
        return
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        const entry = objects.get(key)
        if (!entry) {
          if (req.method === 'HEAD') {
            res.writeHead(404)
            res.end()
            return
          }
          sendXml(
            res,
            404,
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>`,
          )
          return
        }
        res.writeHead(200, {
          'Content-Type': entry.contentType,
          'Content-Length': String(entry.body.length),
          ETag: entry.etag,
          'Last-Modified': entry.lastModified.toUTCString(),
        })
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        res.end(entry.body)
        return
      }

      if (req.method === 'DELETE') {
        objects.delete(key)
        deletedKeys.add(key)
        res.writeHead(204)
        res.end()
        return
      }

      res.writeHead(405)
      res.end()
    } catch {
      sendXml(
        res,
        500,
        `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>Internal error</Message></Error>`,
      )
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Failed to bind disposable S3 emulator to a TCP port')
  }

  return {
    bucket,
    endpoint: `http://127.0.0.1:${address.port}`,
    putFixtureObject(key: string, body: Buffer, contentType = 'application/octet-stream') {
      objects.set(key, makeEntry(body, contentType))
      deletedKeys.delete(key)
    },
    hasObject(key: string) {
      return objects.has(key)
    },
    getObject(key: string) {
      const entry = objects.get(key)
      return entry ? Buffer.from(entry.body) : null
    },
    wasDeleted(key: string) {
      return deletedKeys.has(key)
    },
    listKeys() {
      return [...objects.keys()].sort()
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
      })
    },
  }
}

function registerAttachmentCleanup(
  request: APIRequestContext,
  token: string,
  org: { id: string; tenantId: string },
  partitionCode: string,
  cleanup: Array<() => Promise<unknown>>,
  emulator?: DisposableS3Emulator,
): void {
  const readRows = () =>
    withClient((client) => client.query<{ id: string; storage_path: string }>(
      'select id, storage_path from attachments where tenant_id = $1 and organization_id = $2 and partition_code = $3',
      [org.tenantId, org.id, partitionCode],
    ))

  cleanup.push(async () => {
    const { rows } = await readRows()
    const failures: unknown[] = []
    for (const row of rows) {
      try {
        const response = await apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${row.id}`, {
          token,
          selectedOrgId: org.id,
        })
        expect(response.ok(), `Attachment ${row.id} teardown returned ${response.status()}: ${await response.text()}`).toBe(true)
        if (emulator) {
          expect(emulator.hasObject(row.storage_path), `S3 fixture object ${row.storage_path} must be removed`).toBe(false)
        }
        const readback = await apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${row.id}`, {
          token,
          selectedOrgId: org.id,
        })
        expect(readback.status(), `Deleted attachment ${row.id} must be unavailable`).toBe(404)
      } catch (error) {
        failures.push(error)
      }
    }
    const remaining = (await readRows()).rows.map(({ id }) => id)
    if (remaining.length) failures.push(new Error(`Fixture partition ${partitionCode} retains attachment rows: ${remaining.join(', ')}`))
    if (failures.length) throw new AggregateError(failures, `Attachment teardown failed for ${partitionCode}`)
  })
}

async function createAttachmentPartition(
  org: { id: string; tenantId: string },
  partitionCode: string,
  cleanup: Array<() => Promise<unknown>>,
  options?: { storageDriver?: 'local' | 's3'; configJson?: Record<string, unknown>; title?: string },
): Promise<void> {
  const partitionId = randomUUID()
  const storageDriver = options?.storageDriver ?? 'local'
  const configJson = options?.configJson ?? {}
  const title = options?.title ?? 'QA Tandem Privacy'
  await withClient((client) =>
    client.query(
      `insert into attachment_partitions
         (id, code, title, storage_driver, config_json, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
       values ($1, $2, $3, $4, $5::jsonb, false, false, $6, $7, now(), now())`,
      [partitionId, partitionCode, title, storageDriver, JSON.stringify(configJson), org.tenantId, org.id],
    ),
  )
  cleanup.unshift(() =>
    withClient((client) => client.query('delete from attachment_partitions where id = $1', [partitionId])),
  )
}

async function createIdentityBundle(input: {
  request: APIRequestContext
  superToken: string
  org: { id: string; tenantId: string }
  prefix: string
  suffix: string
  phoneDigits: string
  customFieldKey: string
  partitionCode: string
  cleanup: Array<() => Promise<unknown>>
}): Promise<TandemSubjectIdentity> {
  const { request, superToken, org, prefix, suffix, phoneDigits, customFieldKey, partitionCode, cleanup } = input
  const marker = `${prefix}_${suffix}`
  const email = `${prefix.toLowerCase()}.${suffix}@example.com`
  const phone = `+48501${phoneDigits}`
  const nationalId = `NID-${marker}`

  // 1. CRM Person with encrypted custom field
  const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
    token: superToken,
    selectedOrgId: org.id,
    data: {
      firstName: prefix,
      lastName: marker,
      displayName: `${prefix} ${marker}`,
      primaryEmail: email,
      primaryPhone: phone,
      customFields: { [customFieldKey]: nationalId },
    },
  })
  const personBody = await readJsonSafe<{ id?: string; entityId?: string }>(personRes)
  expect(personRes.status(), `POST /api/customers/people failed: ${JSON.stringify(personBody)}`).toBe(201)
  const personId = personBody?.id ?? personBody?.entityId ?? ''
  expect(personId).toBeTruthy()
  cleanup.unshift(async () => {
    await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/people?id=${encodeURIComponent(personId)}`, {
      token: superToken,
      selectedOrgId: org.id,
    }).catch(() => undefined)
  })

  // 2. CRM address, comment, activity, attachment + Portal user + Staff user/role in parallel
  const portalPassword = `Aa1!Portal${suffix}`
  const staffPassword = `Aa1!Staff${suffix}`
  const roleName = `qa-tandem-${prefix.toLowerCase()}-${suffix}`
  const staffRoleId = await createRoleFixture(request, superToken, { name: roleName, tenantId: org.tenantId })
  cleanup.unshift(() => deleteRoleIfExists(request, superToken, staffRoleId))
  await setRoleAclFeatures(request, superToken, {
    roleId: staffRoleId,
    features: [...TANDEM_STAFF_FEATURES],
    organizations: [org.id],
  })

  const personAttachmentBytes = Buffer.from(`tandem-person-attachment:${marker}:${email}`, 'utf8')
  const [addressRes, commentRes, activityRes, portalRes, staffUserId, personAttachment] = await Promise.all([
    apiRequestWithSelectedOrg(request, 'POST', '/api/customers/addresses', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        entityId: personId,
        name: `${prefix} Home ${marker}`,
        addressLine1: `100 ${marker} Street`,
        city: 'Berlin',
        postalCode: '10115',
        country: 'DE',
        isPrimary: true,
      },
    }),
    apiRequestWithSelectedOrg(request, 'POST', '/api/customers/comments', {
      token: superToken,
      selectedOrgId: org.id,
      data: { entityId: personId, body: `CRM comment for ${marker} (${email})` },
    }),
    apiRequestWithSelectedOrg(request, 'POST', '/api/customers/activities', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        entityId: personId,
        activityType: 'note',
        subject: `CRM activity ${marker}`,
        body: `Called ${phone}`,
      },
    }),
    apiRequestWithSelectedOrg(request, 'POST', '/api/customer_accounts/admin/users', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        email,
        password: portalPassword,
        displayName: `${prefix} Portal ${marker}`,
      },
    }),
    createUserFixture(request, superToken, {
      email,
      password: staffPassword,
      organizationId: org.id,
      roles: [staffRoleId],
    }),
    uploadAttachmentFixture(request, superToken, {
      selectedOrgId: org.id,
      entityId: 'customers:customer_entity',
      partitionCode,
      recordId: personId,
      fileName: `identity-${prefix.toLowerCase()}.txt`,
      mimeType: 'text/plain',
      buffer: personAttachmentBytes,
    }),
  ])

  expect(addressRes.status(), `POST /api/customers/addresses failed`).toBe(201)
  const addressId = (await readJsonSafe<{ id?: string }>(addressRes))?.id ?? ''
  expect(addressId).toBeTruthy()

  expect(commentRes.status(), `POST /api/customers/comments failed`).toBe(201)
  const commentId = (await readJsonSafe<{ id?: string }>(commentRes))?.id ?? ''
  expect(commentId).toBeTruthy()

  expect(activityRes.status(), `POST /api/customers/activities failed`).toBe(201)
  const activityId = (await readJsonSafe<{ id?: string }>(activityRes))?.id ?? ''
  expect(activityId).toBeTruthy()

  const portalBody = await readJsonSafe<{ user?: { id?: string }; id?: string }>(portalRes)
  expect(portalRes.status(), `POST /api/customer_accounts/admin/users failed: ${JSON.stringify(portalBody)}`).toBe(201)
  const portalUserId = portalBody?.user?.id ?? portalBody?.id ?? ''
  expect(portalUserId).toBeTruthy()
  cleanup.unshift(async () => {
    await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customer_accounts/admin/users/${portalUserId}`, {
      token: superToken,
      selectedOrgId: org.id,
    }).catch(() => undefined)
  })

  cleanup.unshift(() => deleteUserIfExists(request, superToken, staffUserId))

  // 3. Log in as staff user (creates real session + token) and create linked staff team member
  const [staffToken, teamMemberRes] = await Promise.all([
    getAuthToken(request, email, staffPassword),
    apiRequestWithSelectedOrg(request, 'POST', '/api/staff/team-members', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        displayName: `${prefix} Staff ${marker}`,
        userId: staffUserId,
      },
    }),
  ])
  const teamMemberBody = await readJsonSafe<{ id?: string }>(teamMemberRes)
  expect(teamMemberRes.status(), `POST /api/staff/team-members failed: ${JSON.stringify(teamMemberBody)}`).toBe(201)
  const teamMemberId = teamMemberBody?.id ?? ''
  expect(teamMemberId).toBeTruthy()
  cleanup.unshift(async () => {
    await apiRequestWithSelectedOrg(request, 'DELETE', `/api/staff/team-members?id=${encodeURIComponent(teamMemberId)}`, {
      token: superToken,
      selectedOrgId: org.id,
    }).catch(() => undefined)
  })

  // 4. Create sidebar preference for staff user so auth export includes preferences
  const sidebarRes = await apiRequestWithSelectedOrg(request, 'PUT', '/api/auth/sidebar/preferences', {
    token: staffToken,
    selectedOrgId: org.id,
    data: { version: 1, groupOrder: ['customers'] },
  })
  expect(sidebarRes.ok(), `PUT /api/auth/sidebar/preferences failed (${sidebarRes.status()})`).toBeTruthy()

  // 5. Log in portal user to create a real portal session
  const portalSession = await portalLogin(request, {
    email,
    password: portalPassword,
    tenantId: org.tenantId,
  })

  return {
    marker,
    email,
    phone,
    nationalId,
    personId,
    addressId,
    commentId,
    activityId,
    portalUserId,
    portalPassword,
    portalSession,
    staffUserId,
    staffRoleId,
    staffPassword,
    staffToken,
    teamMemberId,
    personAttachmentId: personAttachment.id,
    personAttachmentBytes,
  }
}

export async function seedTandemPrivacyFixtures(
  request: APIRequestContext,
  superToken: string,
  cleanup: Array<() => Promise<unknown>>,
  attachmentCleanup: Array<() => Promise<unknown>>,
): Promise<TandemFixtureBundle> {
  const org = await createExportOrganization(request, superToken)
  cleanup.unshift(org.remove)

  // Query live enabled modules from data_exit options
  const optionsRes = await apiRequest(request, 'GET', `/api/data_exit/options?tenantId=${org.tenantId}`, {
    token: superToken,
  })
  expect(optionsRes.status(), 'GET /api/data_exit/options should succeed').toBe(200)
  const optionsBody = await readJsonSafe<{ modules?: string[] }>(optionsRes)
  const enabledModules = optionsBody?.modules ?? []
  const enabledSet = new Set(enabledModules)
  expect(enabledModules.length).toBeGreaterThan(10)

  const unavailableOptionalModules = OPTIONAL_CLOSURE_MODULES.filter((mod) => !enabledSet.has(mod))
  const officialModulesRegistry = inspectOfficialModulesRegistry()
  const strictClosure = parseBooleanToken(process.env.OM_PRIVACY_CLOSURE_REQUIRE_ALL_MODULES) === true
  if (strictClosure) {
    expect(unavailableOptionalModules, 'Enable all optional tandem owners for strict closure').toEqual([])
    expect(officialModulesRegistry.submoduleInstalled, 'Strict closure requires the official-modules checkout').toBe(true)
    expect(officialModulesRegistry.activated.length, 'Strict closure requires at least one active official module').toBeGreaterThan(0)
    expect(
      officialModulesRegistry.activated.filter((moduleId) => !officialModulesRegistry.installed.includes(moduleId)),
      'Activated official packages are missing from the checkout',
    ).toEqual([])
    expect(enabledSet.has('example'), 'Enable the downstream reference module example').toBe(true)
  }
  expect(
    officialModulesRegistry.activated.filter((moduleId) => !enabledSet.has(moduleId)),
    'Activated official modules are missing from the live data_exit options',
  ).toEqual([])

  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const controlSuffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const customFieldKey = `qa_tandem_nid_${suffix}`
  const partitionCode = `qa_tandem_${suffix}`
  registerAttachmentCleanup(request, superToken, org, partitionCode, attachmentCleanup)

  const ids: TandemFixtureBundle['ids'] = {
    commercialOrderId: '',
    commercialInvoiceId: '',
    commercialOrderNoteId: '',
    quoteId: '',
    quoteAttachmentId: '',
    quoteAttachmentBytes: Buffer.alloc(0),
  }

  // Overlap identity-independent setup (Forms definition+distribution and disposable S3 setup)
  // with custom-field/partition setup and target+control identity creation so Test 1 stays well under 20s.
  const formsDefSetupPromise = (async () => {
    const formKey = `qa-tandem-form-${suffix}`
    const createFormRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/forms', {
      token: superToken,
      selectedOrgId: org.id,
      data: { key: formKey, name: `Tandem Form ${suffix}`, defaultLocale: 'en', supportedLocales: ['en'] },
    })
    expect(createFormRes.status()).toBe(201)
    const formId = (await readJsonSafe<{ id?: string }>(createFormRes))?.id ?? ''
    expect(formId).toBeTruthy()
    ids.formId = formId

    const forkRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/versions/fork`, {
      token: superToken,
      selectedOrgId: org.id,
      data: {},
    })
    const forkBody = await readJsonSafe<{ versionId?: string }>(forkRes)
    expect(forkRes.status(), `POST /api/forms/${formId}/versions/fork failed: ${JSON.stringify(forkBody)}`).toBe(201)
    const draftVersionId = forkBody?.versionId ?? ''
    expect(draftVersionId).toBeTruthy()

    const patchVerRes = await apiRequestWithSelectedOrg(
      request,
      'PATCH',
      `/api/forms/${formId}/versions/${draftVersionId}`,
      {
        token: superToken,
        selectedOrgId: org.id,
        data: { schema: buildMinimalFormSchema(), roles: ['admin', 'participant'] },
      },
    )
    expect(patchVerRes.ok(), `PATCH /api/forms/${formId}/versions/${draftVersionId} failed (${patchVerRes.status()})`).toBeTruthy()

    const publishRes = await apiRequestWithSelectedOrg(
      request,
      'POST',
      `/api/forms/${formId}/versions/${draftVersionId}/publish`,
      { token: superToken, selectedOrgId: org.id, data: {} },
    )
    expect(publishRes.status()).toBe(200)

    const distRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/distributions`, {
      token: superToken,
      selectedOrgId: org.id,
      data: { mode: 'personal', defaultLocale: 'en' },
    })
    expect(distRes.status()).toBe(201)
    const distId = (await readJsonSafe<{ id?: string }>(distRes))?.id ?? ''
    expect(distId).toBeTruthy()
    ids.formDistributionId = distId

    cleanup.unshift(() =>
      withClient(async (c) => {
        const subIds = [
          ids.formSubmissionId,
          ids.formPortalSubmissionId,
          ids.controlFormSubmissionId,
          ids.controlFormPortalSubmissionId,
        ].filter((id): id is string => Boolean(id))
        for (const subId of subIds) {
          await c.query('delete from forms_consent_record where submission_id = $1', [subId])
          await c.query('delete from forms_form_access_audit where submission_id = $1', [subId])
          await c.query('delete from forms_form_attachment where submission_id = $1', [subId])
          await c.query('delete from forms_form_submission_actor where submission_id = $1', [subId])
          await c.query('delete from forms_form_submission_revision where submission_id = $1', [subId])
          await c.query('delete from forms_form_submission where id = $1', [subId])
        }
        await c.query('delete from forms_invitation where distribution_id = $1', [distId])
        await c.query('delete from forms_distribution where id = $1', [distId])
        await c.query('delete from forms_form_version where form_id = $1', [formId])
        await c.query('delete from forms_form where id = $1', [formId])
      }),
    )

    return { formKey, formId, distId }
  })()

  const s3SetupPromise = (async (): Promise<{
    s3Emulator: DisposableS3Emulator | null
    s3PartitionCode?: string
  }> => {
    if (!enabledSet.has('storage_s3')) {
      return { s3Emulator: null, s3PartitionCode: undefined }
    }
    const s3Bucket = `qa-tandem-privacy-${suffix}`
    const emulator = await startDisposableS3Emulator(s3Bucket)
    // Push emulator close to the END of cleanup so it remains reachable while all fixture/run cleanups execute
    cleanup.push(async () => {
      try {
        for (const key of emulator.listKeys()) {
          const objectPath = key.split('/').map(encodeURIComponent).join('/')
          const response = await fetch(`${emulator.endpoint}/${emulator.bucket}/${objectPath}`, {
            method: 'DELETE',
            signal: AbortSignal.timeout(5_000),
          })
          expect(response.status, `Disposable S3 teardown of ${key}`).toBe(204)
        }
        expect(emulator.listKeys(), 'Disposable S3 bucket must be empty before shutdown').toEqual([])
      } finally {
        await emulator.close()
      }
    })

    // Save S3 credentials via real Integration Marketplace HTTP API using fixture-only keys
    const saveS3CredsRes = await apiRequestWithSelectedOrg(request, 'PUT', '/api/integrations/storage_s3/credentials', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        credentials: {
          authMode: 'access_keys',
          accessKeyId: `qa-fixture-ak-${suffix}`,
          secretAccessKey: `qa-fixture-sk-${suffix}`,
          region: 'us-east-1',
          bucket: s3Bucket,
          endpoint: emulator.endpoint,
          forcePathStyle: true,
        },
      },
    })
    const saveS3CredsBody = await readJsonSafe<Record<string, unknown>>(saveS3CredsRes)
    expect(
      saveS3CredsRes.ok(),
      `PUT /api/integrations/storage_s3/credentials failed (${saveS3CredsRes.status()}): ${JSON.stringify(saveS3CredsBody)}`,
    ).toBeTruthy()
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query(
          `delete from integration_logs where integration_id = 'storage_s3' and organization_id = $1 and tenant_id = $2`,
          [org.id, org.tenantId],
        )
        await c.query(
          `delete from integration_credentials where integration_id = 'storage_s3' and organization_id = $1 and tenant_id = $2`,
          [org.id, org.tenantId],
        )
      }),
    )

    const partCode = `qa_tandem_s3_${suffix}`
    registerAttachmentCleanup(request, superToken, org, partCode, attachmentCleanup, emulator)
    const [healthRes] = await Promise.all([
      // Verify live S3 health check against the disposable emulator (requires OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true)
      apiRequestWithSelectedOrg(request, 'POST', '/api/integrations/storage_s3/health', {
        token: superToken,
        selectedOrgId: org.id,
        data: {},
      }),
      // Create an S3-backed attachment partition (omitting access keys from partition config so marketplace credential enhancer is exercised)
      createAttachmentPartition(org, partCode, cleanup, {
        storageDriver: 's3',
        title: 'QA Tandem Privacy S3',
        configJson: {
          bucket: s3Bucket,
          region: 'us-east-1',
          endpoint: emulator.endpoint,
          forcePathStyle: true,
        },
      }),
    ])
    const healthBody = await readJsonSafe<{ status?: string; message?: string }>(healthRes)
    expect(
      healthRes.status(),
      `POST /api/integrations/storage_s3/health failed: ${JSON.stringify(healthBody)}`,
    ).toBe(200)
    expect(
      healthBody?.status,
      `storage_s3 health check must be healthy against local disposable emulator (ensure OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true): ${JSON.stringify(healthBody)}`,
    ).toBe('healthy')

    return { s3Emulator: emulator, s3PartitionCode: partCode }
  })()

  // Define custom field on CRM person (entities module) + create local attachment partition
  const [cfDefRes] = await Promise.all([
    apiRequestWithSelectedOrg(request, 'POST', '/api/entities/definitions.batch', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        entityId: 'customers:customer_entity',
        definitions: [
          {
            key: customFieldKey,
            kind: 'text',
            isActive: true,
            configJson: {
              label: `Tandem National ID ${suffix}`,
              encrypted: true,
              privacyIdentifierKind: 'national_id',
            },
          },
        ],
      },
    }),
    createAttachmentPartition(org, partitionCode, cleanup),
  ])
  expect(cfDefRes.status(), `POST /api/entities/definitions.batch failed`).toBe(200)
  cleanup.unshift(() =>
    withClient(async (client) => {
      await client.query(
        `delete from custom_field_values where entity_id = 'customers:customer_entity' and field_key = $1 and tenant_id = $2`,
        [customFieldKey, org.tenantId],
      )
      await client.query(
        `delete from custom_field_defs where entity_id = 'customers:customer_entity' and key = $1 and tenant_id = $2`,
        [customFieldKey, org.tenantId],
      )
    }),
  )

  // Create target + independent positive control identity bundles with completely disjoint suffixes
  const [target, control, formsDef, s3Setup] = await Promise.all([
    createIdentityBundle({
      request,
      superToken,
      org,
      prefix: 'Tandem',
      suffix,
      phoneDigits: '777101',
      customFieldKey,
      partitionCode,
      cleanup,
    }),
    createIdentityBundle({
      request,
      superToken,
      org,
      prefix: 'Control',
      suffix: controlSuffix,
      phoneDigits: '888202',
      customFieldKey,
      partitionCode,
      cleanup,
    }),
    formsDefSetupPromise,
    s3SetupPromise,
  ])
  const { s3Emulator, s3PartitionCode } = s3Setup
  ids.quoteAttachmentBytes = Buffer.from(`tandem-quote-attachment:${target.marker}`, 'utf8')

  const seededModules: SeededModuleRecord[] = [
    {
      moduleId: 'customers',
      classIds: ['customers.people'],
      expectedExportSections: ['person', 'profile', 'addresses', 'comments', 'interactions'],
      writePath: 'api',
    },
    {
      moduleId: 'entities',
      classIds: ['entities.custom_field_values'],
      expectedExportSections: ['custom_field_values'],
      writePath: 'api',
    },
    {
      moduleId: 'customer_accounts',
      classIds: ['customer_accounts.users'],
      expectedExportSections: ['portal_user'],
      writePath: 'api',
    },
    {
      moduleId: 'auth',
      classIds: ['auth.users'],
      expectedExportSections: ['users', 'user_roles', 'sessions', 'user_sidebar_preferences'],
      writePath: 'api',
    },
  ]

  // Start Forms public intake + portal submissions immediately so the 5s autosave window overlaps with all domain waves
  const formsStartPromise = (async () => {
    const { formKey, distId } = formsDef
    const invRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/distributions/${distId}/invitations`, {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        recipients: [
          { email: target.email, name: `Tandem ${target.marker}` },
          { email: control.email, name: `Control ${control.marker}` },
        ],
      },
    })
    expect(invRes.status()).toBe(201)
    const invBody = await readJsonSafe<{ invitations?: Array<{ id: string; rawToken?: string }> }>(invRes)
    const invitations = invBody?.invitations ?? []
    expect(invitations.length).toBe(2)
    const targetInvitation = invitations[0]
    const controlInvitation = invitations[1]
    expect(targetInvitation?.id).toBeTruthy()
    expect(targetInvitation?.rawToken).toBeTruthy()
    expect(controlInvitation?.id).toBeTruthy()
    expect(controlInvitation?.rawToken).toBeTruthy()
    ids.formInvitationId = targetInvitation!.id
    ids.controlFormInvitationId = controlInvitation!.id

    const startPublic = async (rawToken: string) => {
      const ip = uniqueClientIp()
      return withCredentialIsolatedRequest(async (anonymous) => {
        const startRes = await anonymous.post('/api/forms/public/start', {
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
          data: { token: rawToken },
        })
        const startBody = await readJsonSafe<{
          submission?: { id?: string }
          revision?: { id?: string }
          access_token?: string
        }>(startRes)
        expect(startRes.status(), `POST /api/forms/public/start failed: ${JSON.stringify(startBody)}`).toBe(201)
        const submissionId = startBody?.submission?.id ?? ''
        const revisionId = startBody?.revision?.id ?? ''
        const accessToken = startBody?.access_token ?? ''
        expect(submissionId).toBeTruthy()
        expect(revisionId).toBeTruthy()
        expect(accessToken).toBeTruthy()
        return { submissionId, revisionId, accessToken, ip }
      })
    }

    const startPortal = async (identity: TandemSubjectIdentity) => {
      const cookies = portalCookieHeaders(identity.portalSession)
      const startRes = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies,
        data: {
          form_key: formKey,
          subject_type: 'customer',
          subject_id: identity.portalUserId,
        },
      })
      const startBody = await readJsonSafe<{
        submission?: { id?: string }
        revision?: { id?: string }
      }>(startRes)
      expect(startRes.status(), `POST /api/forms/form-submissions failed: ${JSON.stringify(startBody)}`).toBe(201)
      const submissionId = startBody?.submission?.id ?? ''
      const revisionId = startBody?.revision?.id ?? ''
      expect(submissionId).toBeTruthy()
      expect(revisionId).toBeTruthy()
      return { submissionId, revisionId, cookies }
    }

    const [targetPublicStart, controlPublicStart, targetPortalStart, controlPortalStart] = await Promise.all([
      startPublic(targetInvitation!.rawToken!),
      startPublic(controlInvitation!.rawToken!),
      startPortal(target),
      startPortal(control),
    ])

    ids.formSubmissionId = targetPublicStart.submissionId
    ids.formPublicAccessToken = targetPublicStart.accessToken
    ids.formPortalSubmissionId = targetPortalStart.submissionId
    ids.controlFormSubmissionId = controlPublicStart.submissionId
    ids.controlFormPortalSubmissionId = controlPortalStart.submissionId

    return {
      startedAt: Date.now(),
      targetPublicStart,
      controlPublicStart,
      targetPortalStart,
      controlPortalStart,
    }
  })()

  // --- Independent positive control domain records (must survive target erasure untouched) ---
  const controlDomainPromise = (async () => {
    const [ctrlOrderRes, ctrlClaimRes, ctrlPrioRes, ctrlMsgRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          customerEntityId: control.personId,
          currencyCode: 'EUR',
          customerSnapshot: {
            customer: {
              id: control.personId,
              kind: 'person',
              displayName: `Control ${control.marker}`,
              primaryEmail: control.email,
              primaryPhone: control.phone,
            },
          },
          comments: `Control order comment ${control.marker}`,
          lines: [{ name: `Control Item ${suffix}`, quantity: 1, currencyCode: 'EUR', unitPriceNet: 50 }],
        },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/warranty_claims', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          claimType: 'warranty',
          customerId: control.personId,
          customerName: `Control ${control.marker}`,
          contactEmail: control.email,
          notes: `Control claim ${control.marker}`,
          lines: [{ productName: 'Control Widget', sku: `CTRL-${suffix}`, faultDescription: 'Control check', qtyClaimed: 1 }],
        },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/example/customer-priorities', {
        token: superToken,
        selectedOrgId: org.id,
        data: { customerId: control.personId, priority: 'normal' },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/messages', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          subject: `Control msg ${control.marker}`,
          body: `Control body ${control.marker}`,
          recipients: [{ userId: control.staffUserId, type: 'to' }],
          objects: [{ entityModule: 'customers', entityType: 'person', entityId: control.personId }],
        },
      }),
    ])
    expect(ctrlOrderRes.status()).toBe(201)
    const orderId = (await readJsonSafe<{ id?: string; orderId?: string }>(ctrlOrderRes))?.id ?? ''
    expect(orderId).toBeTruthy()
    const ctrlInvRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/invoices', {
      token: superToken,
      selectedOrgId: org.id,
      data: { orderId, currencyCode: 'EUR' },
    })
    expect(ctrlInvRes.status()).toBe(201)
    const ctrlInvBody = await readJsonSafe<{ id?: string; invoiceId?: string }>(ctrlInvRes)
    const invoiceId = ctrlInvBody?.invoiceId ?? ctrlInvBody?.id ?? ''
    expect(invoiceId).toBeTruthy()
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from sales_invoices where id = $1', [invoiceId])
        await c.query('delete from sales_order_lines where order_id = $1', [orderId])
        await c.query('delete from sales_orders where id = $1', [orderId])
      }),
    )

    expect(ctrlClaimRes.status()).toBe(201)
    const warrantyClaimId = (await readJsonSafe<{ id?: string }>(ctrlClaimRes))?.id ?? ''
    expect(warrantyClaimId).toBeTruthy()
    cleanup.unshift(async () => {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/warranty_claims?id=${warrantyClaimId}`, {
        token: superToken,
        selectedOrgId: org.id,
      }).catch(() => undefined)
    })

    expect(ctrlPrioRes.status()).toBe(201)
    const examplePriorityId = (await readJsonSafe<{ id?: string }>(ctrlPrioRes))?.id ?? ''
    expect(examplePriorityId).toBeTruthy()
    cleanup.unshift(async () => {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/example/customer-priorities?id=${examplePriorityId}`, {
        token: superToken,
        selectedOrgId: org.id,
      }).catch(() => undefined)
    })

    expect(ctrlMsgRes.status()).toBe(201)
    const messageId = (await readJsonSafe<{ id?: string }>(ctrlMsgRes))?.id ?? ''
    expect(messageId).toBeTruthy()
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from message_objects where message_id = $1', [messageId])
        await c.query('delete from message_recipients where message_id = $1', [messageId])
        await c.query('delete from messages where id = $1', [messageId])
      }),
    )

    return { orderId, invoiceId, warrantyClaimId, examplePriorityId, messageId }
  })()

  // --- Module seeders (grouped in parallel batches for speed within 20s per-test budget) ---

  // Batch 1: Sales (commercial order + invoice + note + quote + attachment), Staff children + Planner, Example, Notifications
  const salesPromise = (async () => {
    const [orderRes, quoteRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          customerEntityId: target.personId,
          currencyCode: 'EUR',
          customerSnapshot: {
            customer: {
              id: target.personId,
              kind: 'person',
              displayName: `Tandem ${target.marker}`,
              primaryEmail: target.email,
              primaryPhone: target.phone,
              secretTag: `STRIP_ME_${target.marker}`,
              personProfile: { firstName: 'Tandem', lastName: target.marker, email: target.email },
            },
            contact: { firstName: 'Tandem', lastName: target.marker, email: target.email },
          },
          billingAddressSnapshot: {
            name: `Tandem ${target.marker}`,
            addressLine1: `200 VAT Street ${suffix}`,
            city: 'Berlin',
            postalCode: '10115',
            country: 'DE',
            email: target.email,
            phone: target.phone,
            disallowedNote: `STRIP_ADDR_${target.marker}`,
          },
          shippingAddressSnapshot: {
            name: `Tandem ${target.marker}`,
            addressLine1: `201 Ship Street ${suffix}`,
            city: 'Munich',
            postalCode: '80331',
            country: 'DE',
            phone: target.phone,
          },
          taxInfo: {
            vatId: `DE999${suffix.slice(0, 6)}`,
            currencyCode: 'EUR',
            disallowedTaxMemo: `STRIP_TAX_${target.marker}`,
          },
          comments: `Private order comment ${target.marker} ${target.email}`,
          internalNotes: `Private internal note ${target.marker} ${target.phone}`,
          customerReference: `CUST-REF-${target.marker}`,
          externalReference: `EXT-REF-${target.marker}`,
          lines: [{ name: `Commercial Product ${suffix}`, quantity: 1, currencyCode: 'EUR', unitPriceNet: 120 }],
        },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/sales/quotes', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          customerEntityId: target.personId,
          currencyCode: 'EUR',
          customerSnapshot: {
            customer: { id: target.personId, kind: 'person', displayName: `Tandem ${target.marker}`, primaryEmail: target.email },
          },
          comments: `Quote comment ${target.marker}`,
          lines: [{ name: `Quote Item ${suffix}`, quantity: 1, currencyCode: 'EUR', unitPriceNet: 40 }],
        },
      }),
    ])
    const orderBody = await readJsonSafe<{ id?: string; orderId?: string }>(orderRes)
    expect(orderRes.status(), `POST /api/sales/orders failed: ${JSON.stringify(orderBody)}`).toBe(201)
    ids.commercialOrderId = orderBody?.id ?? orderBody?.orderId ?? ''
    expect(ids.commercialOrderId).toBeTruthy()

    const quoteBody = await readJsonSafe<{ id?: string; quoteId?: string }>(quoteRes)
    expect(quoteRes.status(), `POST /api/sales/quotes failed: ${JSON.stringify(quoteBody)}`).toBe(201)
    ids.quoteId = quoteBody?.id ?? quoteBody?.quoteId ?? ''
    expect(ids.quoteId).toBeTruthy()

    const [invRes, noteRes, quoteAttachment] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/sales/invoices', {
        token: superToken,
        selectedOrgId: org.id,
        data: { orderId: ids.commercialOrderId, currencyCode: 'EUR' },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/sales/notes', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          contextType: 'order',
          contextId: ids.commercialOrderId,
          orderId: ids.commercialOrderId,
          body: `Order note ${target.marker} ${target.email}`,
        },
      }),
      uploadAttachmentFixture(request, superToken, {
        selectedOrgId: org.id,
        entityId: 'sales:sales_quote',
        partitionCode,
        recordId: ids.quoteId,
        fileName: `quote-spec-${suffix}.txt`,
        mimeType: 'text/plain',
        buffer: ids.quoteAttachmentBytes,
      }),
    ])
    const invBody = await readJsonSafe<{ id?: string; invoiceId?: string }>(invRes)
    expect(invRes.status(), `POST /api/sales/invoices failed: ${JSON.stringify(invBody)}`).toBe(201)
    ids.commercialInvoiceId = invBody?.invoiceId ?? invBody?.id ?? ''
    expect(ids.commercialInvoiceId).toBeTruthy()

    const noteBody = await readJsonSafe<{ id?: string }>(noteRes)
    expect(noteRes.status(), `POST /api/sales/notes failed: ${JSON.stringify(noteBody)}`).toBe(201)
    ids.commercialOrderNoteId = noteBody?.id ?? ''
    ids.quoteAttachmentId = quoteAttachment.id

    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from sales_notes where order_id = $1 or context_id = $1', [ids.commercialOrderId])
        await c.query('delete from sales_invoices where id = $1', [ids.commercialInvoiceId])
        await c.query('delete from sales_order_lines where order_id = $1', [ids.commercialOrderId])
        await c.query('delete from sales_orders where id = $1', [ids.commercialOrderId])
        await c.query('delete from sales_quote_lines where quote_id = $1', [ids.quoteId])
        await c.query('delete from sales_quotes where id = $1', [ids.quoteId])
      }),
    )

    seededModules.push({
      moduleId: 'sales',
      classIds: ['sales.documents'],
      expectedExportSections: ['orders', 'quotes', 'invoices', 'notes'],
      writePath: 'api',
    })
  })()

  const staffPlannerPromise = (async () => {
    const [addrRes, commentRes, leaveRes, plannerRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/staff/addresses', {
        token: superToken,
        selectedOrgId: org.id,
        data: { entityId: target.teamMemberId, addressLine1: `Staff Way ${target.marker}`, city: 'Berlin' },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/staff/comments', {
        token: superToken,
        selectedOrgId: org.id,
        data: { entityId: target.teamMemberId, body: `Staff comment ${target.marker}` },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/staff/leave-requests', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          memberId: target.teamMemberId,
          timezone: 'UTC',
          startDate: '2026-07-01',
          endDate: '2026-07-02',
          note: `Vacation note ${target.marker}`,
        },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/planner/availability', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          subjectType: 'member',
          subjectId: target.teamMemberId,
          timezone: 'UTC',
          rrule: 'FREQ=WEEKLY;BYDAY=MO',
          kind: 'availability',
          note: `Shift ${target.marker}`,
        },
      }),
    ])
    expect(addrRes.status()).toBe(201)
    ids.staffAddressId = (await readJsonSafe<{ id?: string }>(addrRes))?.id
    expect(commentRes.status()).toBe(201)
    ids.staffCommentId = (await readJsonSafe<{ id?: string }>(commentRes))?.id
    expect(leaveRes.status()).toBe(201)
    ids.staffLeaveRequestId = (await readJsonSafe<{ id?: string }>(leaveRes))?.id
    if (ids.staffLeaveRequestId) {
      const acceptRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/staff/leave-requests/accept', {
        token: superToken,
        selectedOrgId: org.id,
        data: { id: ids.staffLeaveRequestId, decisionComment: `Approved for ${target.marker}` },
      })
      expect(acceptRes.ok(), `POST /api/staff/leave-requests/accept failed (${acceptRes.status()})`).toBeTruthy()
      cleanup.unshift(() =>
        withClient((c) => c.query('delete from staff_leave_requests where id = $1', [ids.staffLeaveRequestId])),
      )
    }

    expect(plannerRes.status()).toBe(201)
    ids.plannerRuleId = (await readJsonSafe<{ id?: string }>(plannerRes))?.id
    cleanup.unshift(() =>
      withClient((c) => c.query('delete from planner_availability_rules where id = $1', [ids.plannerRuleId])),
    )

    seededModules.push(
      {
        moduleId: 'staff',
        classIds: ['staff.team_members'],
        expectedExportSections: ['staff_team_members', 'staff_team_member_addresses', 'staff_team_member_comments', 'staff_leave_requests'],
        writePath: 'api',
      },
      {
        moduleId: 'planner',
        classIds: ['planner.member_rules'],
        expectedExportSections: ['planner_availability_rules'],
        writePath: 'api',
      },
    )
  })()

  const examplePromise = (async () => {
    const [prioRes, todoRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/example/customer-priorities', {
        token: superToken,
        selectedOrgId: org.id,
        data: { customerId: target.personId, priority: 'high' },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/example/todos', {
        token: target.staffToken,
        selectedOrgId: org.id,
        data: { title: `Tandem Todo ${suffix}` },
      }),
    ])
    expect(prioRes.status()).toBe(201)
    ids.examplePriorityId = (await readJsonSafe<{ id?: string }>(prioRes))?.id
    expect(todoRes.status()).toBe(201)
    const todoId = (await readJsonSafe<{ id?: string }>(todoRes))?.id ?? ''
    expect(todoId).toBeTruthy()
    const bulkRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/example/todos/bulk-complete', {
      token: target.staffToken,
      selectedOrgId: org.id,
      data: { ids: [todoId], idempotencyKey: randomUUID() },
    })
    expect(bulkRes.status()).toBe(202)
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from example_customer_priorities where id = $1', [ids.examplePriorityId])
        await c.query('delete from example_todo_bulk_operations where user_id = $1', [target.staffUserId])
        await c.query('delete from todos where id = $1', [todoId])
      }),
    )
    seededModules.push({
      moduleId: 'example',
      classIds: ['example.customer_priorities', 'example.todo_bulk_operations'],
      expectedExportSections: ['example_customer_priorities', 'example_todo_bulk_operations'],
      writePath: 'api',
    })
  })()

  const commsAndNotifPromise = (async () => {
    const [notifRes, prefRes, internalMsgRes, extMsgRes, channelConnectRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/notifications', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          recipientUserId: target.staffUserId,
          type: 'system.test',
          title: `Alert ${target.marker}`,
          body: `Notification body ${target.marker}`,
        },
      }),
      apiRequestWithSelectedOrg(request, 'PUT', '/api/notifications/preferences', {
        token: target.staffToken,
        selectedOrgId: org.id,
        data: { preferences: [{ notificationTypeId: 'system.test', channel: 'in_app', enabled: false }] },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/messages', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          subject: `Internal msg ${target.marker}`,
          body: `Message body ${target.marker}`,
          recipients: [{ userId: target.staffUserId, type: 'to' }],
          objects: [{ entityModule: 'customers', entityType: 'person', entityId: target.personId }],
        },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/messages', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          visibility: 'public',
          externalEmail: target.email,
          externalName: `Tandem ${target.marker}`,
          subject: `External msg ${target.marker}`,
          body: `External body ${target.marker}`,
          sendViaEmail: false,
        },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/communication_channels/test-seed', {
        token: target.staffToken,
        selectedOrgId: org.id,
        data: {
          action: 'connect-channel',
          displayName: `Mailbox ${target.marker}`,
          externalIdentifier: target.email,
        },
      }),
    ])
    expect(notifRes.status()).toBe(201)
    ids.notificationId = (await readJsonSafe<{ id?: string }>(notifRes))?.id
    expect(prefRes.ok()).toBeTruthy()
    expect(internalMsgRes.status()).toBe(201)
    ids.internalMessageId = (await readJsonSafe<{ id?: string }>(internalMsgRes))?.id
    expect(extMsgRes.status()).toBe(201)
    ids.externalMessageId = (await readJsonSafe<{ id?: string }>(extMsgRes))?.id
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from notifications where recipient_user_id = $1', [target.staffUserId])
        await c.query('delete from notification_preferences where user_id = $1', [target.staffUserId])
        for (const mid of [ids.internalMessageId, ids.externalMessageId].filter(Boolean)) {
          await c.query('delete from message_objects where message_id = $1', [mid])
          await c.query('delete from message_recipients where message_id = $1', [mid])
          await c.query('delete from messages where id = $1', [mid])
        }
      }),
    )

    let channelWritePath: 'api' | 'sql_fallback' = 'api'
    let channelNote: string | undefined
    if (channelConnectRes.status() === 201) {
      ids.channelId = (await readJsonSafe<{ channelId?: string }>(channelConnectRes))?.channelId
      expect(ids.channelId).toBeTruthy()
      const ingestRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/communication_channels/test-seed', {
        token: target.staffToken,
        selectedOrgId: org.id,
        data: {
          action: 'ingest-inbound',
          channelId: ids.channelId,
          senderIdentifier: target.email,
          senderDisplayName: `Tandem ${target.marker}`,
          subject: `Channel inbound ${target.marker}`,
          body: `Inbound body ${target.marker}`,
          externalMessageId: `ext-msg-${suffix}`,
          externalConversationId: `ext-conv-${suffix}`,
        },
      })
      expect(ingestRes.status()).toBe(201)
      cleanup.unshift(() =>
        withClient(async (c) => {
          await c.query('delete from external_messages where channel_id = $1', [ids.channelId])
          await c.query('delete from external_conversations where channel_id = $1', [ids.channelId])
          await c.query('delete from communication_channels where id = $1', [ids.channelId])
        }),
      )
    } else {
      channelWritePath = 'sql_fallback'
      channelNote = `POST /api/communication_channels/test-seed returned ${channelConnectRes.status()}; seeded via SQL`
      const chanId = randomUUID()
      const convId = randomUUID()
      const extMsgId = randomUUID()
      ids.channelId = chanId
      await withClient(async (c) => {
        await c.query(
          `insert into communication_channels (id, provider_key, channel_type, display_name, user_id, is_active, is_primary, visibility, status, organization_id, tenant_id, created_at, updated_at)
           values ($1, '__test_seed__', 'email', $2, $3, true, false, 'private', 'connected', $4, $5, now(), now())`,
          [chanId, `Mailbox ${target.marker}`, target.staffUserId, org.id, org.tenantId],
        )
        await c.query(
          `insert into external_conversations (id, channel_id, external_conversation_id, subject, contact_person_id, assigned_user_id, organization_id, tenant_id, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, now(), now())`,
          [convId, chanId, `ext-conv-${suffix}`, `Channel conv ${target.marker}`, target.personId, target.staffUserId, org.id, org.tenantId],
        )
        await c.query(
          `insert into external_messages (id, channel_id, conversation_id, external_message_id, direction, sender_identifier, sender_display_name, organization_id, tenant_id, created_at)
           values ($1, $2, $3, $4, 'inbound', $5, $6, $7, $8, now())`,
          [extMsgId, chanId, convId, `ext-msg-${suffix}`, target.email, `Tandem ${target.marker}`, org.id, org.tenantId],
        )
      })
      cleanup.unshift(() =>
        withClient(async (c) => {
          await c.query('delete from external_messages where id = $1', [extMsgId])
          await c.query('delete from external_conversations where id = $1', [convId])
          await c.query('delete from communication_channels where id = $1', [chanId])
        }),
      )
    }

    seededModules.push(
      {
        moduleId: 'notifications',
        classIds: ['notifications.user_notifications'],
        expectedExportSections: ['notifications', 'notification_preferences'],
        writePath: 'api',
      },
      {
        moduleId: 'messages',
        classIds: ['messages.messages'],
        expectedExportSections: ['messages', 'message_recipients', 'message_objects'],
        writePath: 'api',
      },
      {
        moduleId: 'communication_channels',
        classIds: ['communication_channels.conversations'],
        expectedExportSections: ['communication_channels', 'external_conversations', 'external_messages'],
        writePath: channelWritePath,
        note: channelNote,
      },
    )
  })()

  // Wave 1 (background): Forms starts + Workflows (poll) run across both waves without blocking Wave 2
  // Wave 1 (core): Control domain, Sales, Staff/Planner, Example, Comms/Notif, AI Assistant, Warranty, Checkout/Cart

  const workflowsPromise = (async () => {
    const workflowId = `qa-tandem-wf-${suffix}`
    const defRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/workflows/definitions', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        workflowId,
        workflowName: `Tandem Workflow ${suffix}`,
        version: 1,
        enabled: true,
        definition: {
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            { stepId: 'end', stepName: 'End', stepType: 'END' },
          ],
          transitions: [
            { transitionId: 't-start-end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' },
          ],
        },
      },
    })
    expect(defRes.status()).toBe(201)
    const defId = (await readJsonSafe<{ data?: { id?: string } }>(defRes))?.data?.id ?? ''

    const instRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/workflows/instances', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        workflowId,
        initialContext: { personId: target.personId, marker: target.marker, email: target.email },
        metadata: { entityType: 'customers:person', entityId: target.personId },
      },
    })
    expect(instRes.status()).toBe(201)
    const instBody = await readJsonSafe<{ data?: { instance?: { id?: string; status?: string }; id?: string } }>(instRes)
    const instId = instBody?.data?.instance?.id ?? instBody?.data?.id ?? ''
    expect(instId).toBeTruthy()
    ids.workflowInstanceId = instId

    // Ensure workflow instance is terminal so erasure is not blocked as open_case
    await expect
      .poll(async () => {
        const res = await apiRequestWithSelectedOrg(request, 'GET', `/api/workflows/instances/${instId}`, {
          token: superToken,
          selectedOrgId: org.id,
        })
        const body = await readJsonSafe<{ data?: { status?: string } }>(res)
        const st = body?.data?.status ?? ''
        if (st && !['COMPLETED', 'FAILED', 'CANCELLED', 'COMPENSATED'].includes(st)) {
          await apiRequestWithSelectedOrg(request, 'POST', `/api/workflows/instances/${instId}/cancel`, {
            token: superToken,
            selectedOrgId: org.id,
            data: { reason: 'qa_tandem_terminal' },
          }).catch(() => undefined)
        }
        return st
      }, { intervals: [150, 300, 500], timeout: 5_000 })
      .toMatch(/^(COMPLETED|FAILED|CANCELLED|COMPENSATED)$/)

    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from workflow_events where workflow_instance_id = $1', [instId])
        await c.query('delete from step_instances where workflow_instance_id = $1', [instId])
        await c.query('delete from workflow_instances where id = $1', [instId])
        if (defId) await c.query('delete from workflow_definitions where id = $1', [defId])
      }),
    )

    seededModules.push({
      moduleId: 'workflows',
      classIds: ['workflows.instances'],
      expectedExportSections: ['workflow_instances'],
      writePath: 'api',
    })
  })()

  const aiAssistantPromise = (async () => {
    const convKey = `qa-tandem-chat-${suffix}`
    const importRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/ai_assistant/ai/conversations/import', {
      token: target.staffToken,
      selectedOrgId: org.id,
      data: {
        conversation: { conversationId: convKey, agentId: 'general', title: `AI Chat ${target.marker}` },
        messages: [{ clientMessageId: `msg-${suffix}`, role: 'user', content: `Private prompt ${target.marker} ${target.email}` }],
      },
    })
    expect(importRes.status(), `POST /api/ai_assistant/ai/conversations/import failed`).toBe(200)
    ids.aiConversationId = convKey

    // Also create a real AI session key so api_keys.session_keys is seeded via real HTTP API
    const sessionKeyRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/ai_assistant/session-key', {
      token: target.staffToken,
      selectedOrgId: org.id,
      data: {},
    })
    expect(sessionKeyRes.status(), `POST /api/ai_assistant/session-key failed`).toBe(200)

    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from ai_chat_messages where conversation_id = $1 and tenant_id = $2', [convKey, org.tenantId])
        await c.query('delete from ai_chat_conversation_participants where conversation_id = $1 and tenant_id = $2', [convKey, org.tenantId])
        await c.query('delete from ai_chat_conversations where conversation_id = $1 and tenant_id = $2', [convKey, org.tenantId])
        await c.query('delete from api_keys where session_user_id = $1', [target.staffUserId])
      }),
    )

    seededModules.push(
      {
        moduleId: 'ai_assistant',
        classIds: ['ai_assistant.conversations'],
        expectedExportSections: ['ai_chat_conversations', 'ai_chat_messages'],
        writePath: 'api',
      },
      {
        moduleId: 'api_keys',
        classIds: ['api_keys.session_keys'],
        expectedExportSections: ['api_keys'],
        writePath: 'api',
      },
    )
  })()

  const warrantyPromise = (async () => {
    const [claimRes, regRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/warranty_claims', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          claimType: 'warranty',
          customerId: target.personId,
          customerName: `Tandem ${target.marker}`,
          contactEmail: target.email,
          notes: `Warranty note ${target.marker}`,
          lines: [{ productName: 'Tandem Device', sku: `TD-${suffix}`, faultDescription: `Fault ${target.marker}`, qtyClaimed: 1 }],
        },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/warranty_claims/registrations', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          serialNumber: `SN-TANDEM-${suffix}`,
          customerId: target.personId,
          productName: 'Tandem Device',
          notes: `Registration ${target.marker}`,
        },
      }),
    ])
    expect(claimRes.status()).toBe(201)
    ids.warrantyClaimId = (await readJsonSafe<{ id?: string }>(claimRes))?.id ?? ''
    expect(ids.warrantyClaimId).toBeTruthy()
    expect(regRes.status()).toBe(201)
    ids.warrantyRegistrationId = (await readJsonSafe<{ id?: string }>(regRes))?.id ?? ''

    // Transition claim to terminal 'cancelled' so it does not block erasure as open_case
    const transRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/warranty_claims/transition', {
      token: superToken,
      selectedOrgId: org.id,
      data: { id: ids.warrantyClaimId, toStatus: 'cancelled' },
    })
    expect(transRes.status()).toBe(200)

    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from warranty_claim_events where claim_id = $1', [ids.warrantyClaimId])
        await c.query('delete from warranty_claim_lines where claim_id = $1', [ids.warrantyClaimId])
        await c.query('delete from warranty_claims where id = $1', [ids.warrantyClaimId])
        if (ids.warrantyRegistrationId) {
          await c.query('delete from warranty_claim_registrations where id = $1', [ids.warrantyRegistrationId])
        }
      }),
    )

    seededModules.push({
      moduleId: 'warranty_claims',
      classIds: ['warranty_claims.claims'],
      expectedExportSections: ['warranty_claims', 'warranty_claim_registrations'],
      writePath: 'api',
    })
  })()

  const checkoutAndCartPromise = (async () => {
    // Checkout: create active link via real API, submit via real public API, then ensure terminal status
    const linkRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/checkout/links', {
      token: superToken,
      selectedOrgId: org.id,
      data: {
        name: `Tandem Checkout ${suffix}`,
        pricingMode: 'fixed',
        fixedPriceAmount: 25,
        fixedPriceCurrencyCode: 'EUR',
        gatewayProviderKey: 'mock',
        status: 'active',
      },
    })
    let checkoutWritePath: 'api' | 'sql_fallback' = 'api'
    let checkoutNote: string | undefined
    if (linkRes.status() === 201) {
      const linkBody = await readJsonSafe<{ id?: string; slug?: string }>(linkRes)
      ids.checkoutLinkId = linkBody?.id
      const slug = linkBody?.slug ?? ''
      const submitRes = await request.post(`/api/checkout/pay/${encodeURIComponent(slug)}/submit`, {
        headers: { 'Idempotency-Key': `idem-tandem-${suffix}-0001` },
        data: {
          customerData: {
            firstName: 'Tandem',
            lastName: target.marker,
            email: target.email,
            phone: target.phone,
            customerId: target.personId,
          },
        },
      })
      if (submitRes.status() === 201) {
        ids.checkoutTransactionId = (await readJsonSafe<{ transactionId?: string; id?: string }>(submitRes))?.transactionId
        if (ids.checkoutTransactionId) {
          // Mock gateway leaves transaction in pending/processing (which blocks erasure as open_case); settle to 'completed'
          await withClient((c) =>
            c.query(
              `update checkout_transactions set status = 'completed', email = $2, first_name = 'Tandem', last_name = $3, phone = $4 where id = $1`,
              [ids.checkoutTransactionId, target.email, target.marker, target.phone],
            ),
          )
          checkoutNote = 'Created via POST /api/checkout/links + /pay/[slug]/submit; settled mock transaction status to completed for terminal erasure'
        }
      }
    }
    if (!ids.checkoutTransactionId) {
      checkoutWritePath = 'sql_fallback'
      checkoutNote = 'Checkout public submit unavailable for mock gateway; seeded terminal completed transaction via SQL'
      const linkId = ids.checkoutLinkId ?? randomUUID()
      const txId = randomUUID()
      ids.checkoutTransactionId = txId
      await withClient((c) =>
        c.query(
          `insert into checkout_transactions (id, organization_id, tenant_id, link_id, status, amount, currency_code, idempotency_key, first_name, last_name, email, phone, customer_data, created_at, updated_at)
           values ($1, $2, $3, $4, 'completed', 25, 'EUR', $5, 'Tandem', $6, $7, $8, $9::jsonb, now(), now())`,
          [
            txId,
            org.id,
            org.tenantId,
            linkId,
            `idem-sql-${suffix}`,
            target.marker,
            target.email,
            target.phone,
            JSON.stringify({ customerId: target.personId, email: target.email, phone: target.phone }),
          ],
        ),
      )
    }
    cleanup.unshift(() =>
      withClient(async (c) => {
        if (ids.checkoutTransactionId) {
          await c.query('delete from checkout_transactions where id = $1', [ids.checkoutTransactionId])
        }
        if (ids.checkoutLinkId) {
          await c.query('delete from checkout_links where id = $1', [ids.checkoutLinkId])
        }
      }),
    )
    seededModules.push({
      moduleId: 'checkout',
      classIds: ['checkout.transactions'],
      expectedExportSections: ['checkout_transactions'],
      writePath: checkoutWritePath,
      note: checkoutNote,
    })

    // Cart: requires storefront host/buyer session to bind customerId via POST /api/cart/current; seed SQL row bound to person+portal+email
    const cartId = randomUUID()
    ids.cartId = cartId
    await withClient((c) =>
      c.query(
        `insert into carts (id, organization_id, tenant_id, token_hash, channel, kind, status, currency_code, locale, customer_id, customer_user_id, email, customer_group_ids, tax_mode, buyer_digest, totals, totals_computed_at, requires_approval, last_activity_at, expires_at, created_at, updated_at)
         values ($1, $2, $3, $4, 'storefront', 'basket', 'active', 'EUR', 'en', $5, $6, $7, '[]'::jsonb, 'gross', $8, '{}'::jsonb, now(), false, now(), now() + interval '7 days', now(), now())`,
        [cartId, org.id, org.tenantId, `cart-hash-${suffix}`, target.personId, target.portalUserId, target.email, `buyer-${target.marker}`],
      ),
    )
    cleanup.unshift(() => withClient((c) => c.query('delete from carts where id = $1', [cartId])))
    seededModules.push({
      moduleId: 'cart',
      classIds: ['cart.carts'],
      expectedExportSections: ['carts'],
      writePath: 'sql_fallback',
      note: 'POST /api/cart/current binds customerId/customerUserId strictly from storefront Host + buyer session; no admin write route exists',
    })
  })()

  await Promise.all([
    controlDomainPromise,
    salesPromise,
    staffPlannerPromise,
    examplePromise,
    commsAndNotifPromise,
    aiAssistantPromise,
    warrantyPromise,
    checkoutAndCartPromise,
  ])
  const ctrlDomain = await controlDomainPromise

  // Wave 2: User modules, Promotions, SQL-backed core modules, S3 uploads, and Opt-in Enterprise + marketing_automation modules
  const userModulesPromise = (async () => {
    const [dashLayoutRes, dashWidgetsRes, deviceRes, perspRes, groupRes, docRes, lockRes, privReqRes, inboxRes] =
      await Promise.all([
        apiRequestWithSelectedOrg(request, 'PUT', '/api/dashboards/layout', {
          token: target.staffToken,
          selectedOrgId: org.id,
          data: { items: [] },
        }),
        apiRequestWithSelectedOrg(request, 'PUT', '/api/dashboards/users/widgets', {
          token: superToken,
          selectedOrgId: org.id,
          data: { userId: target.staffUserId, mode: 'override', widgetIds: [] },
        }),
        apiRequestWithSelectedOrg(request, 'POST', '/api/devices/admin/devices', {
          token: superToken,
          selectedOrgId: org.id,
          data: { userId: target.staffUserId, deviceId: `qa-dev-${suffix}`, platform: 'web' },
        }),
        apiRequestWithSelectedOrg(request, 'POST', '/api/perspectives/customers.people', {
          token: target.staffToken,
          selectedOrgId: org.id,
          data: { name: `Tandem View ${target.marker}`, settings: {} },
        }),
        apiRequestWithSelectedOrg(request, 'POST', '/api/customer_groups/customer-groups', {
          token: superToken,
          selectedOrgId: org.id,
          data: {
            tenantId: org.tenantId,
            code: `qa_grp_${suffix}`,
            name: `QA Group ${suffix}`,
            kind: 'b2c',
            priority: 10_000 + (parseInt(suffix.slice(0, 5), 16) % 800_000),
          },
        }),
        apiRequestWithSelectedOrg(request, 'POST', '/api/documents', {
          token: superToken,
          selectedOrgId: org.id,
          data: { title: `Tandem Shared Doc ${suffix}` },
        }),
        apiRequestWithSelectedOrg(request, 'POST', '/api/record_locks/acquire', {
          token: target.staffToken,
          selectedOrgId: org.id,
          data: { resourceKind: 'customers.person', resourceId: target.personId },
        }),
        apiRequestWithSelectedOrg(request, 'POST', '/api/privacy/requests', {
          token: superToken,
          selectedOrgId: org.id,
          data: {
            requestedRight: 'access_export',
            subjectRef: { kind: 'customers:person', id: target.personId },
            organizationId: org.id,
            idempotencyKey: randomUUID(),
          },
        }),
        apiRequestWithSelectedOrg(request, 'POST', '/api/inbox_ops/extract', {
          token: target.staffToken,
          selectedOrgId: org.id,
          data: { title: `Inbox ${target.marker}`, text: `Customer ${target.marker} (${target.email}) asked about an order.` },
        }),
      ])

    expect(dashLayoutRes.ok()).toBeTruthy()
    expect(dashWidgetsRes.ok()).toBeTruthy()
    expect(deviceRes.status()).toBe(201)
    ids.deviceId = (await readJsonSafe<{ id?: string }>(deviceRes))?.id
    expect(perspRes.status()).toBe(200)
    ids.perspectiveId = (await readJsonSafe<{ perspective?: { id?: string } }>(perspRes))?.perspective?.id

    expect(groupRes.status()).toBe(201)
    ids.customerGroupId = (await readJsonSafe<{ id?: string }>(groupRes))?.id ?? ''
    const memberRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customer_groups/customer-groups/memberships', {
      token: superToken,
      selectedOrgId: org.id,
      data: { groupId: ids.customerGroupId, customerId: target.personId },
    })
    expect(memberRes.status()).toBe(201)
    ids.customerGroupMembershipId = (await readJsonSafe<{ id?: string }>(memberRes))?.id

    expect(docRes.status()).toBe(201)
    ids.documentId = (await readJsonSafe<{ id?: string }>(docRes))?.id ?? ''
    // Share document to target staff user FIRST so they can favorite and watch it
    const shareRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/documents/${ids.documentId}/shares`, {
      token: superToken,
      selectedOrgId: org.id,
      data: { principalType: 'user', principalId: target.staffUserId, permission: 'viewer' },
    })
    expect(shareRes.status(), `POST /api/documents/${ids.documentId}/shares failed (${shareRes.status()})`).toBe(201)
    ids.documentShareId = (await readJsonSafe<{ id?: string }>(shareRes))?.id

    const [favRes, watchRes, docLinkRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', `/api/documents/${ids.documentId}/favorite`, {
        token: target.staffToken,
        selectedOrgId: org.id,
        data: {},
      }),
      apiRequestWithSelectedOrg(request, 'POST', `/api/documents/${ids.documentId}/watch`, {
        token: target.staffToken,
        selectedOrgId: org.id,
        data: {},
      }),
      apiRequestWithSelectedOrg(request, 'POST', `/api/documents/${ids.documentId}/links`, {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          entityType: 'customer-person',
          entityId: target.personId,
          label: `Tandem ${target.marker}`,
          href: `/backend/customers/people/${target.personId}`,
          source: 'related-panel',
        },
      }),
    ])
    expect(favRes.ok(), `POST /api/documents/${ids.documentId}/favorite failed (${favRes.status()})`).toBeTruthy()
    expect(watchRes.ok(), `POST /api/documents/${ids.documentId}/watch failed (${watchRes.status()})`).toBeTruthy()
    expect(docLinkRes.status(), `POST /api/documents/${ids.documentId}/links failed (${docLinkRes.status()})`).toBe(201)
    ids.documentLinkId = (await readJsonSafe<{ id?: string }>(docLinkRes))?.id

    expect(lockRes.ok()).toBeTruthy()
    expect(privReqRes.status()).toBe(201)
    const privReqBody = await readJsonSafe<{ id?: string; updatedAt?: string }>(privReqRes)
    ids.privacyRequestId = privReqBody?.id

    // Close the privacy request if close API allows withdrawing a newly received request; else verify closed state
    if (ids.privacyRequestId) {
      const closeRes = await apiRequest(request, 'POST', `/api/privacy/requests/${ids.privacyRequestId}/close`, {
        token: superToken,
        headers: {
          cookie: `om_selected_org=${encodeURIComponent(org.id)}`,
          ...(privReqBody?.updatedAt ? { 'x-om-expected-updated-at': privReqBody.updatedAt } : {}),
        },
        data: { disposition: 'withdrawn' },
      })
      if (!closeRes.ok()) {
        // Fallback: privacy requests stay retained without blocking erasure; mark closed only if needed
        await withClient((c) =>
          c.query(`update privacy_requests set state = 'closed', closed_at = now() where id = $1`, [ids.privacyRequestId]),
        )
      }
    }

    let inboxWritePath: 'api' | 'sql_fallback' = 'api'
    let inboxNote: string | undefined
    if (inboxRes.status() === 200) {
      ids.inboxEmailId = (await readJsonSafe<{ emailId?: string }>(inboxRes))?.emailId
    }
    if (!ids.inboxEmailId) {
      inboxWritePath = 'sql_fallback'
      inboxNote = `POST /api/inbox_ops/extract returned ${inboxRes.status()}; seeded inbox_emails via SQL`
      const emailId = randomUUID()
      ids.inboxEmailId = emailId
      await withClient((c) =>
        c.query(
          `insert into inbox_emails (id, forwarded_by_address, to_address, subject, received_at, status, is_active, organization_id, tenant_id, created_at, updated_at)
           values ($1, $2, 'inbox@example.com', $3, now(), 'processed', true, $4, $5, now(), now())`,
          [emailId, target.email, `Inbox ${target.marker}`, org.id, org.tenantId],
        ),
      )
    }

    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from dashboard_layouts where user_id = $1', [target.staffUserId])
        await c.query('delete from dashboard_user_widgets where user_id = $1', [target.staffUserId])
        await c.query('delete from user_devices where user_id = $1', [target.staffUserId])
        await c.query('delete from perspectives where user_id = $1', [target.staffUserId])
        await c.query('delete from customer_group_memberships where group_id = $1', [ids.customerGroupId])
        await c.query('delete from customer_groups where id = $1', [ids.customerGroupId])
        await c.query('delete from document_favorites where document_id = $1', [ids.documentId])
        await c.query('delete from document_watchers where document_id = $1', [ids.documentId])
        await c.query('delete from document_shares where document_id = $1', [ids.documentId])
        await c.query('delete from document_entity_links where document_id = $1', [ids.documentId])
        await c.query('delete from documents where id = $1', [ids.documentId])
        await c.query('delete from record_locks where locked_by_user_id = $1', [target.staffUserId])
        if (ids.privacyRequestId) {
          await c.query('delete from privacy_request_events where request_id = $1', [ids.privacyRequestId])
          await c.query('delete from privacy_request_actions where request_id = $1', [ids.privacyRequestId])
          await c.query('delete from privacy_requests where id = $1', [ids.privacyRequestId])
        }
        if (ids.inboxEmailId) {
          await c.query('delete from inbox_emails where id = $1', [ids.inboxEmailId])
        }
      }),
    )

    seededModules.push(
      {
        moduleId: 'dashboards',
        classIds: ['dashboards.user_dashboards'],
        expectedExportSections: ['dashboard_layouts', 'dashboard_user_widgets'],
        writePath: 'api',
      },
      {
        moduleId: 'devices',
        classIds: ['devices.user_devices'],
        expectedExportSections: ['user_devices'],
        writePath: 'api',
      },
      {
        moduleId: 'perspectives',
        classIds: ['perspectives.user_perspectives'],
        expectedExportSections: ['perspectives'],
        writePath: 'api',
      },
      {
        moduleId: 'customer_groups',
        classIds: ['customer_groups.memberships'],
        expectedExportSections: ['customer_group_memberships'],
        writePath: 'api',
      },
      {
        moduleId: 'documents',
        classIds: ['documents.user_links'],
        expectedExportSections: ['document_favorites', 'document_watchers', 'document_shares', 'document_entity_links'],
        writePath: 'api',
      },
      {
        moduleId: 'record_locks',
        classIds: ['record_locks.locks'],
        expectedExportSections: ['record_locks'],
        writePath: 'api',
      },
      {
        moduleId: 'privacy',
        classIds: ['privacy.requests'],
        expectedExportSections: ['privacy_requests'],
        writePath: 'api',
      },
      {
        moduleId: 'inbox_ops',
        classIds: ['inbox_ops.emails'],
        expectedExportSections: ['inbox_emails'],
        writePath: inboxWritePath,
        note: inboxNote,
      },
    )
  })()

  const promotionsPromise = (async () => {
    const codeStr = `QAT${suffix.toUpperCase()}`
    const [codeRes, promoRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/promotions/codes', {
        token: superToken,
        selectedOrgId: org.id,
        data: { name: `Tandem Code ${suffix}`, type: 'static', code: codeStr, usage: 'unlimited', active: true },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/promotions', {
        token: superToken,
        selectedOrgId: org.id,
        data: { name: `Tandem Promo ${suffix}`, order: 1, active: true },
      }),
    ])
    expect(codeRes.status()).toBe(201)
    ids.promotionCodeId = (await readJsonSafe<{ id?: string }>(codeRes))?.id ?? ''
    expect(promoRes.status()).toBe(201)
    ids.promotionId = (await readJsonSafe<{ id?: string }>(promoRes))?.id ?? ''

    const [reserveRes, useRes, registerRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/promotions/codes/reserve', {
        token: superToken,
        selectedOrgId: org.id,
        data: { codeString: codeStr, cartId: randomUUID(), customerId: target.personId },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/promotions/codes/use', {
        token: superToken,
        selectedOrgId: org.id,
        data: { codeId: ids.promotionCodeId, codeString: codeStr, cartId: randomUUID(), customerId: target.personId, type: 'static' },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/promotions/usage/register', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          orderId: randomUUID(),
          orderType: 'order',
          customerId: target.personId,
          currency: 'EUR',
          appliedPromotions: [{ promotionId: ids.promotionId, promotionName: `Tandem Promo ${suffix}`, effects: [] }],
        },
      }),
    ])
    expect(reserveRes.ok()).toBeTruthy()
    expect(useRes.ok()).toBeTruthy()
    expect(registerRes.ok()).toBeTruthy()

    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from promotion_code_reservations where code_id = $1', [ids.promotionCodeId])
        await c.query('delete from promotion_code_usages where code_id = $1', [ids.promotionCodeId])
        await c.query('delete from promotion_usages where promotion_id = $1', [ids.promotionId])
        await c.query('delete from promotion_codes where id = $1', [ids.promotionCodeId])
        await c.query('delete from promotions where id = $1', [ids.promotionId])
      }),
    )
    seededModules.push({
      moduleId: 'promotions',
      classIds: ['promotions.customer_usages'],
      expectedExportSections: ['promotion_code_reservations', 'promotion_code_usages', 'promotion_usages'],
      writePath: 'api',
    })
  })()

  // SQL-backed / env-gated core modules where no self-contained HTTP write API exists
  const auxCorePromise = (async () => {
    // 1. phone_calls: no HTTP write API (telephony provider ingest only)
    const callId = randomUUID()
    const participantId = randomUUID()
    ids.phoneCallId = callId
    await withClient(async (c) => {
      await c.query(
        `insert into phone_calls (id, organization_id, tenant_id, provider_key, external_call_id, direction, status, ingest_status, created_at, updated_at)
         values ($1, $2, $3, 'tillio', $4, 'inbound', 'completed', 'complete', now(), now())`,
        [callId, org.id, org.tenantId, `ext-call-${suffix}`],
      )
      await c.query(
        `insert into phone_call_participants (id, organization_id, tenant_id, phone_call_id, role, display_name, email, phone_number, metadata, created_at, updated_at)
         values ($1, $2, $3, $4, 'caller', $5, $6, $7, $8::jsonb, now(), now())`,
        [participantId, org.id, org.tenantId, callId, `Tandem ${target.marker}`, target.email, target.phone, JSON.stringify({ personId: target.personId })],
      )
    })
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from phone_call_participants where id = $1', [participantId])
        await c.query('delete from phone_calls where id = $1', [callId])
      }),
    )
    seededModules.push({
      moduleId: 'phone_calls',
      classIds: ['phone_calls.calls'],
      expectedExportSections: ['phone_calls', 'phone_call_participants'],
      writePath: 'sql_fallback',
      note: 'phone_calls exposes GET /api/phone_calls/calls only; calls are ingested by telephony provider webhooks',
    })

    // 2. integrations.user_credentials: per-user OAuth rows (user_id IS NOT NULL) have no direct HTTP write API
    const credId = randomUUID()
    await withClient((c) =>
      c.query(
        `insert into integration_credentials (id, integration_id, credentials, user_id, organization_id, tenant_id, created_at, updated_at)
         values ($1, 'channel_gmail', '{}'::json, $2, $3, $4, now(), now())`,
        [credId, target.staffUserId, org.id, org.tenantId],
      ),
    )
    cleanup.unshift(() => withClient((c) => c.query('delete from integration_credentials where id = $1', [credId])))
    seededModules.push({
      moduleId: 'integrations',
      classIds: ['integrations.user_credentials'],
      expectedExportSections: ['integration_credentials'],
      writePath: 'sql_fallback',
      note: 'PUT /api/integrations/[id]/credentials writes org-wide (user_id IS NULL) rows only; per-user rows require live OAuth callback',
    })

    // 3. push_notifications: try real API if push device+channel exist, else SQL delivery row
    const pushDeliveryId = randomUUID()
    ids.pushDeliveryId = pushDeliveryId
    await withClient((c) =>
      c.query(
        `insert into push_notification_deliveries (id, tenant_id, organization_id, notification_type_id, user_device_id, user_id, provider, token_snapshot, silent, status, attempts, payload, created_at, updated_at)
         values ($1, $2, $3, 'system.test', $4, $5, 'push_stub', $6, false, 'sent', 1, $7::json, now(), now())`,
        [pushDeliveryId, org.tenantId, org.id, ids.deviceId ?? randomUUID(), target.staffUserId, `tok-${suffix}`, JSON.stringify({ title: `Push ${target.marker}` })],
      ),
    )
    cleanup.unshift(() =>
      withClient((c) => c.query('delete from push_notification_deliveries where id = $1', [pushDeliveryId])),
    )
    seededModules.push({
      moduleId: 'push_notifications',
      classIds: ['push_notifications.deliveries'],
      expectedExportSections: ['push_notification_deliveries'],
      writePath: 'sql_fallback',
      note: 'POST /api/push_notifications/custom-send returns enqueued=0 without an active push CommunicationChannel + device pushToken',
    })

    // 4. guided_tours: try real PUT API first; fallback to SQL when GUIDED_TOUR_ENABLED is off
    let guidedWritePath: 'api' | 'sql_fallback' = 'api'
    let guidedNote: string | undefined
    const guidedRes = await apiRequestWithSelectedOrg(request, 'PUT', '/api/guided_tours/states/workflows.first-run', {
      token: target.staffToken,
      selectedOrgId: org.id,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'pick-definition' },
    })
    if (!guidedRes.ok()) {
      guidedWritePath = 'sql_fallback'
      guidedNote = `PUT /api/guided_tours/states/workflows.first-run returned ${guidedRes.status()} (GUIDED_TOUR_ENABLED gate); seeded via SQL`
      await withClient((c) =>
        c.query(
          `insert into guided_tour_states (id, tenant_id, organization_id, user_id, tour_id, tour_version, status, step_key, created_at, updated_at)
           values ($1, $2, $3, $4, 'workflows.first-run', 1, 'in_progress', 'pick-definition', now(), now())`,
          [randomUUID(), org.tenantId, org.id, target.staffUserId],
        ),
      )
    }
    cleanup.unshift(() =>
      withClient((c) => c.query('delete from guided_tour_states where user_id = $1', [target.staffUserId])),
    )
    seededModules.push({
      moduleId: 'guided_tours',
      classIds: ['guided_tours.tour_states'],
      expectedExportSections: ['guided_tour_states'],
      writePath: guidedWritePath,
      note: guidedNote,
    })

    // 5. onboarding: POST /api/onboarding/onboarding is gated by SELF_SERVICE_ONBOARDING_ENABLED and refuses existing user emails
    const onboardId = randomUUID()
    await withClient((c) =>
      c.query(
        `insert into onboarding_requests (id, email, token_hash, status, first_name, last_name, organization_name, terms_accepted, tenant_id, organization_id, user_id, expires_at, created_at)
         values ($1, $2, $3, 'completed', 'Tandem', $4, $5, true, $6, $7, $8, now() + interval '1 day', now())`,
        [onboardId, target.email, `onb-hash-${suffix}`, target.marker, org.name, org.tenantId, org.id, target.staffUserId],
      ),
    )
    cleanup.unshift(() => withClient((c) => c.query('delete from onboarding_requests where id = $1', [onboardId])))
    seededModules.push({
      moduleId: 'onboarding',
      classIds: ['onboarding.requests'],
      expectedExportSections: ['onboarding_requests'],
      writePath: 'sql_fallback',
      note: 'POST /api/onboarding/onboarding requires SELF_SERVICE_ONBOARDING_ENABLED=true and refuses existing user emails',
    })
  })()

  const optInPromises: Promise<unknown>[] = [
    userModulesPromise,
    promotionsPromise,
    auxCorePromise,
    workflowsPromise,
    formsStartPromise,
  ]

  if (enabledSet.has('storage_s3') && s3Emulator && s3PartitionCode) {
    optInPromises.push(
      (async () => {
        const targetS3Bytes = Buffer.from(`tandem-s3-target-attachment:${target.marker}:${target.email}`, 'utf8')
        const controlS3Bytes = Buffer.from(`tandem-s3-control-attachment:${control.marker}:${control.email}`, 'utf8')
        const [targetS3Attachment, controlS3Attachment] = await Promise.all([
          uploadAttachmentFixture(request, superToken, {
            selectedOrgId: org.id,
            entityId: 'customers:customer_entity',
            partitionCode: s3PartitionCode,
            recordId: target.personId,
            fileName: `s3-target-${suffix}.txt`,
            mimeType: 'text/plain',
            buffer: targetS3Bytes,
          }),
          uploadAttachmentFixture(request, superToken, {
            selectedOrgId: org.id,
            entityId: 'customers:customer_entity',
            partitionCode: s3PartitionCode,
            recordId: control.personId,
            fileName: `s3-control-${controlSuffix}.txt`,
            mimeType: 'text/plain',
            buffer: controlS3Bytes,
          }),
        ])
        ids.targetS3AttachmentId = targetS3Attachment.id
        ids.targetS3AttachmentBytes = targetS3Bytes
        ids.controlS3AttachmentId = controlS3Attachment.id
        ids.controlS3AttachmentBytes = controlS3Bytes

        const s3Rows = await withClient((c) =>
          c.query<{ id: string; storage_path: string }>(
            'select id, storage_path from attachments where id in ($1, $2)',
            [targetS3Attachment.id, controlS3Attachment.id],
          ),
        )
        ids.targetS3AttachmentKey = s3Rows.rows.find((row) => row.id === targetS3Attachment.id)?.storage_path
        ids.controlS3AttachmentKey = s3Rows.rows.find((row) => row.id === controlS3Attachment.id)?.storage_path
        expect(ids.targetS3AttachmentKey, 'Target S3 attachment must have a storage_path').toBeTruthy()
        expect(ids.controlS3AttachmentKey, 'Control S3 attachment must have a storage_path').toBeTruthy()
      })(),
    )
  }

  if (enabledSet.has('security')) {
    optInPromises.push(
      (async () => {
        const sudoTokens = new Map<string, string>()
        const mfaSelfManageRequest = async (
          identity: TandemSubjectIdentity,
          method: 'PUT' | 'POST',
          path: string,
          data: unknown,
        ) => {
          const orgHeaders = {
            Cookie: `om_selected_tenant=${encodeURIComponent(org.tenantId)}; om_selected_org=${encodeURIComponent(org.id)}`,
          }
          const cachedSudo = sudoTokens.get(identity.staffUserId)
          const first = await apiRequest(request, method, path, {
            token: identity.staffToken,
            data,
            headers: cachedSudo ? { ...orgHeaders, 'x-sudo-token': cachedSudo } : orgHeaders,
          })
          if (first.status() !== 403) return first
          const firstBody = await readJsonSafe<{ error?: string }>(first)
          if (firstBody?.error !== 'sudo_required') return first
          const challengeRes = await apiRequest(request, 'POST', '/api/security/sudo', {
            token: identity.staffToken,
            data: { targetIdentifier: 'security.mfa.self.manage' },
            headers: orgHeaders,
          })
          if (challengeRes.status() !== 200) return null
          const challenge = await readJsonSafe<{ sessionId?: string }>(challengeRes)
          const verifyRes = await apiRequest(request, 'POST', '/api/security/sudo/verify', {
            token: identity.staffToken,
            data: {
              sessionId: challenge?.sessionId,
              targetIdentifier: 'security.mfa.self.manage',
              methodType: 'password',
              payload: { password: identity.staffPassword },
            },
            headers: orgHeaders,
          })
          if (verifyRes.status() !== 200) return null
          const verified = await readJsonSafe<{ sudoToken?: string }>(verifyRes)
          if (!verified?.sudoToken) return null
          sudoTokens.set(identity.staffUserId, verified.sudoToken)
          return apiRequest(request, method, path, {
            token: identity.staffToken,
            data,
            headers: { ...orgHeaders, 'x-sudo-token': verified.sudoToken },
          })
        }

        const enrollTotpForIdentity = async (identity: TandemSubjectIdentity): Promise<'api' | 'sql_fallback'> => {
          const prepRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/security/mfa/provider/totp', {
            token: identity.staffToken,
            selectedOrgId: org.id,
            data: {},
          })
          if (prepRes.status() === 200) {
            const prepBody = await readJsonSafe<{ setupId?: string; clientData?: { secret?: string } }>(prepRes)
            const setupId = prepBody?.setupId ?? ''
            const secret = prepBody?.clientData?.secret ?? ''
            expect(setupId).toBeTruthy()
            expect(secret).toBeTruthy()
            const totpCode = generateTotpCode(secret)
            const verifyRes = await mfaSelfManageRequest(identity, 'PUT', '/api/security/mfa/provider/totp', {
              setupId,
              payload: { code: totpCode },
            })
            if (verifyRes) {
              expect(verifyRes.status(), `PUT /api/security/mfa/provider/totp failed`).toBe(200)
              const regenRes = await mfaSelfManageRequest(identity, 'POST', '/api/security/mfa/recovery-codes/regenerate', {})
              expect(regenRes?.status(), `POST /api/security/mfa/recovery-codes/regenerate failed`).toBe(200)
              return 'api'
            }
          }
          await withClient((c) =>
            c.query(
              `insert into user_mfa_methods (id, tenant_id, organization_id, principal_type, user_id, type, is_active, label, created_at, updated_at)
               values ($1, $2, $3, 'user', $4, 'totp', true, $5, now(), now())`,
              [randomUUID(), org.tenantId, org.id, identity.staffUserId, `TOTP ${identity.marker}`],
            ),
          )
          return 'sql_fallback'
        }

        const targetWritePath = await enrollTotpForIdentity(target)
        const controlWritePath = await enrollTotpForIdentity(control)
        ids.controlMfaEnrolled = true

        cleanup.unshift(() =>
          withClient(async (c) => {
            for (const uid of [target.staffUserId, control.staffUserId]) {
              await c.query('delete from sudo_sessions where user_id = $1', [uid])
              await c.query('delete from mfa_recovery_codes where user_id = $1', [uid])
              await c.query('delete from mfa_challenges where user_id = $1', [uid])
              await c.query('delete from mfa_verification_states where user_id = $1', [uid])
              await c.query('delete from user_mfa_methods where user_id = $1', [uid])
            }
          }),
        )
        seededModules.push({
          moduleId: 'security',
          classIds: ['security.mfa'],
          expectedExportSections: targetWritePath === 'api' ? ['user_mfa_methods', 'mfa_recovery_codes'] : ['user_mfa_methods'],
          writePath: targetWritePath,
          note:
            targetWritePath === 'api' && controlWritePath === 'api'
              ? 'Target and positive-control TOTP enrolled via real /api/security/mfa/provider/totp'
              : 'Fell back to SQL user_mfa_methods insert',
        })
      })(),
    )
  }

  if (enabledSet.has('sso')) {
    optInPromises.push(
      (async () => {
        const ssoConfigId = randomUUID()
        const ssoId = randomUUID()
        const ssoRoleGrantId = randomUUID()
        const ssoDeactivationId = randomUUID()
        const ssoScimLogId = randomUUID()
        const controlSsoId = randomUUID()
        const targetExternalId = `scim-ext-${target.marker}`

        ids.ssoConfigId = ssoConfigId
        ids.ssoIdentityId = ssoId
        ids.ssoRoleGrantId = ssoRoleGrantId
        ids.ssoDeactivationId = ssoDeactivationId
        ids.ssoScimLogId = ssoScimLogId
        ids.controlSsoIdentityId = controlSsoId

        await withClient(async (c) => {
          // Fixture-only SSO config referencing target staff user as authorization_user_id (exercises sso.staff_attribution)
          await c.query(
            `insert into sso_configs (id, tenant_id, organization_id, name, protocol, issuer, client_id, allowed_domains, jit_enabled, auto_link_by_email, is_active, sso_required, authorization_user_id, created_at, updated_at)
             values ($1, $2, $3, $4, 'oidc', $5, $6, $7::jsonb, true, true, false, false, $8, now(), now())`,
            [
              ssoConfigId,
              org.tenantId,
              org.id,
              `QA Fixture SSO ${suffix}`,
              `https://idp.fixture.invalid/realms/${suffix}`,
              `qa-fixture-client-${suffix}`,
              JSON.stringify([`fixture-${suffix}.example.invalid`]),
              target.staffUserId,
            ],
          )
          await c.query(
            `insert into sso_identities (id, tenant_id, organization_id, sso_config_id, user_id, idp_subject, idp_email, idp_name, idp_groups, external_id, provisioning_method, created_at, updated_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, '["qa-group"]'::jsonb, $9, 'scim', now(), now())`,
            [
              ssoId,
              org.tenantId,
              org.id,
              ssoConfigId,
              target.staffUserId,
              `idp-sub-${target.marker}`,
              target.email,
              `Tandem ${target.marker}`,
              targetExternalId,
            ],
          )
          await c.query(
            `insert into sso_role_grants (id, tenant_id, organization_id, user_id, role_id, sso_config_id, created_at)
             values ($1, $2, $3, $4, $5, $6, now())`,
            [ssoRoleGrantId, org.tenantId, org.id, target.staffUserId, target.staffRoleId, ssoConfigId],
          )
          await c.query(
            `insert into sso_user_deactivations (id, tenant_id, organization_id, user_id, sso_config_id, deactivated_at, created_at)
             values ($1, $2, $3, $4, $5, now() - interval '1 hour', now())`,
            [ssoDeactivationId, org.tenantId, org.id, target.staffUserId, ssoConfigId],
          )
          await c.query(
            `insert into scim_provisioning_log (id, tenant_id, organization_id, sso_config_id, operation, resource_type, resource_id, scim_external_id, response_status, created_at)
             values ($1, $2, $3, $4, 'create', 'User', $5, $6, 201, now())`,
            [ssoScimLogId, org.tenantId, org.id, ssoConfigId, ssoId, targetExternalId],
          )
          // Positive control SSO identity (must survive target erasure untouched)
          await c.query(
            `insert into sso_identities (id, tenant_id, organization_id, sso_config_id, user_id, idp_subject, idp_email, idp_name, idp_groups, provisioning_method, created_at, updated_at)
             values ($1, $2, $3, $4, $5, $6, $7, $8, '["qa-group"]'::jsonb, 'jit', now(), now())`,
            [
              controlSsoId,
              org.tenantId,
              org.id,
              ssoConfigId,
              control.staffUserId,
              `idp-sub-${control.marker}`,
              control.email,
              `Control ${control.marker}`,
            ],
          )
        })
        cleanup.unshift(() =>
          withClient(async (c) => {
            await c.query('delete from scim_provisioning_log where id = $1', [ssoScimLogId])
            await c.query('delete from sso_role_grants where id = $1', [ssoRoleGrantId])
            await c.query('delete from sso_user_deactivations where id = $1', [ssoDeactivationId])
            await c.query('delete from sso_identities where id in ($1, $2)', [ssoId, controlSsoId])
            await c.query('delete from sso_configs where id = $1', [ssoConfigId])
          }),
        )
        seededModules.push({
          moduleId: 'sso',
          classIds: ['sso.identities'],
          expectedExportSections: ['sso_identities', 'sso_role_grants', 'sso_user_deactivations'],
          writePath: 'sql_fallback',
          note: 'SSO identity creation requires live OIDC IdP discovery/DNS verification or active SCIM token; seeded sso_configs (fixture-only), sso_identities, sso_role_grants, sso_user_deactivations, scim_provisioning_log, and control sso_identities via SQL',
        })
      })(),
    )
  }

  if (enabledSet.has('agent_orchestrator')) {
    optInPromises.push(
      (async () => {
        const procId = randomUUID()
        const wfId = randomUUID()
        const runId = randomUUID()
        const proposalId = randomUUID()
        const correctionId = randomUUID()
        const grantId = randomUUID()

        const ctrlProcId = randomUUID()
        const ctrlWfId = randomUUID()
        const ctrlRunId = randomUUID()
        const ctrlGrantId = randomUUID()

        ids.agentProcessInstanceId = procId
        ids.agentWorkflowInstanceId = wfId
        ids.agentRunId = runId
        ids.agentProposalId = proposalId
        ids.agentCorrectionId = correctionId
        ids.agentDelegationGrantId = grantId
        ids.controlAgentProcessInstanceId = ctrlProcId
        ids.controlAgentRunId = ctrlRunId
        ids.controlAgentDelegationGrantId = ctrlGrantId

        let runArtifactId: string | null = null
        let contextBundleId: string | null = null
        let runArtifactS3Key: string | null = null
        let traceArtifactS3Key: string | null = null
        let traceContentS3Key: string | null = null
        let ctrlRunArtifactId: string | null = null
        let ctrlRunArtifactS3Key: string | null = null

        if (s3Emulator) {
          runArtifactId = randomUUID()
          contextBundleId = randomUUID()
          ctrlRunArtifactId = randomUUID()

          runArtifactS3Key = `agent-run-artifacts/org_${org.id}/tenant_${org.tenantId}/artifact-${suffix}.enc`
          traceArtifactS3Key = `agent-trace-artifacts/org_${org.id}/tenant_${org.tenantId}/run-output-${suffix}.json`
          traceContentS3Key = `agent-trace-content/org_${org.id}/tenant_${org.tenantId}/context-${suffix}.json`
          ctrlRunArtifactS3Key = `agent-run-artifacts/org_${org.id}/tenant_${org.tenantId}/control-artifact-${controlSuffix}.enc`

          s3Emulator.putFixtureObject(
            runArtifactS3Key,
            Buffer.from(JSON.stringify({ caption: Buffer.from(`target-artifact-${target.marker}`).toString('base64') }), 'utf8'),
            'application/octet-stream',
          )
          s3Emulator.putFixtureObject(
            traceArtifactS3Key,
            Buffer.from(JSON.stringify({ output: `target-trace-output-${target.marker}` }), 'utf8'),
            'application/json',
          )
          s3Emulator.putFixtureObject(
            traceContentS3Key,
            Buffer.from(JSON.stringify({ input: `target-trace-context-${target.marker}` }), 'utf8'),
            'application/json',
          )
          s3Emulator.putFixtureObject(
            ctrlRunArtifactS3Key,
            Buffer.from(JSON.stringify({ caption: Buffer.from(`control-artifact-${control.marker}`).toString('base64') }), 'utf8'),
            'application/octet-stream',
          )

          ids.agentRunArtifactId = runArtifactId
          ids.agentContextBundleId = contextBundleId
          ids.agentRunArtifactS3Key = runArtifactS3Key
          ids.agentTraceArtifactS3Key = traceArtifactS3Key
          ids.agentTraceContentS3Key = traceContentS3Key
          ids.controlAgentRunArtifactId = ctrlRunArtifactId
          ids.controlAgentRunArtifactS3Key = ctrlRunArtifactS3Key
        }

        await withClient(async (c) => {
          // Target terminal process tree (linked via workflow_instance_id so loadProcessTree discovers runs, proposals, corrections, artifacts, and bundles)
          await c.query(
            `insert into process_instances (id, tenant_id, organization_id, workflow_instance_id, status, subject_type, subject_id, subject_label, subject_title, input, run_count, pending_proposal_count, opened_at, last_activity_at, completed_at, created_at, updated_at)
             values ($1, $2, $3, $4, 'completed', 'customers:person', $5, $6, $7, $8::jsonb, 1, 0, now(), now(), now(), now(), now())`,
            [
              procId,
              org.tenantId,
              org.id,
              wfId,
              target.personId,
              `Process ${target.marker}`,
              `Case ${target.marker}`,
              JSON.stringify({ personId: target.personId, email: target.email, marker: target.marker }),
            ],
          )
          await c.query(
            `insert into agent_runs (id, tenant_id, organization_id, agent_id, source, workflow_instance_id, status, input, output, output_artifact_key, completed_at, created_at, updated_at)
             values ($1, $2, $3, 'qa-tandem-agent', 'runtime', $4, 'completed', $5::jsonb, $6::jsonb, $7, now(), now(), now())`,
            [
              runId,
              org.tenantId,
              org.id,
              wfId,
              JSON.stringify({ prompt: `Assist ${target.marker} (${target.email})` }),
              JSON.stringify({ summary: `Completed for ${target.marker}` }),
              traceArtifactS3Key,
            ],
          )
          await c.query(
            `insert into agent_proposals (id, tenant_id, organization_id, agent_id, run_id, workflow_instance_id, payload, source, disposition, created_at, updated_at)
             values ($1, $2, $3, 'qa-tandem-agent', $4, $5, $6::jsonb, 'runtime', 'approved', now(), now())`,
            [
              proposalId,
              org.tenantId,
              org.id,
              runId,
              wfId,
              JSON.stringify({ action: 'notify', target: target.email, marker: target.marker }),
            ],
          )
          await c.query(
            `insert into agent_corrections (id, tenant_id, organization_id, workflow_instance_id, agent_run_id, proposal_id, corrected_by_user_id, action, proposed_value, corrected_value, reason, created_at)
             values ($1, $2, $3, $4, $5, $6, $7, 'edited', $8::jsonb, $9::jsonb, $10, now())`,
            [
              correctionId,
              org.tenantId,
              org.id,
              wfId,
              runId,
              proposalId,
              target.staffUserId,
              JSON.stringify({ note: `Proposed ${target.marker}` }),
              JSON.stringify({ note: `Corrected ${target.marker}` }),
              `Operator correction for ${target.marker}`,
            ],
          )
          if (runArtifactId && runArtifactS3Key && contextBundleId && traceContentS3Key) {
            const artifactPayload = Buffer.from(`target-artifact-${target.marker}`, 'utf8')
            await c.query(
              `insert into agent_run_artifacts (id, tenant_id, organization_id, run_id, file_name, mime_type, file_size, sha256, storage_key, caption, source, created_at)
               values ($1, $2, $3, $4, $5, 'text/plain', $6, $7, $8, $9, 'agent_output', now())`,
              [
                runArtifactId,
                org.tenantId,
                org.id,
                runId,
                `artifact-${suffix}.txt`,
                artifactPayload.length,
                createHash('sha256').update(artifactPayload).digest('hex'),
                runArtifactS3Key,
                `Target artifact ${target.marker}`,
              ],
            )
            await c.query(
              `insert into agent_context_bundles (id, tenant_id, organization_id, agent_run_id, workflow_instance_id, capability, routed_sources, sources, token_budget, tokens_used, payload_ref, created_at)
               values ($1, $2, $3, $4, $5, 'customer.summary', '[]'::jsonb, '[]'::jsonb, 4000, 120, $6, now())`,
              [contextBundleId, org.tenantId, org.id, runId, wfId, traceContentS3Key],
            )
          }
          await c.query(
            `insert into agent_delegation_grants (id, tenant_id, organization_id, agent_principal_id, agent_user_id, delegator_user_id, scopes, created_at, updated_at)
             values ($1, $2, $3, $4, $5, $6, '["agent_orchestrator.agents.run"]'::jsonb, now(), now())`,
            [grantId, org.tenantId, org.id, randomUUID(), randomUUID(), target.staffUserId],
          )

          // Positive control process tree + delegation grant (must survive target erasure untouched)
          await c.query(
            `insert into process_instances (id, tenant_id, organization_id, workflow_instance_id, status, subject_type, subject_id, subject_label, subject_title, input, run_count, pending_proposal_count, opened_at, last_activity_at, completed_at, created_at, updated_at)
             values ($1, $2, $3, $4, 'completed', 'customers:person', $5, $6, $7, $8::jsonb, 1, 0, now(), now(), now(), now(), now())`,
            [
              ctrlProcId,
              org.tenantId,
              org.id,
              ctrlWfId,
              control.personId,
              `Control Process ${control.marker}`,
              `Control Case ${control.marker}`,
              JSON.stringify({ personId: control.personId, email: control.email, marker: control.marker }),
            ],
          )
          await c.query(
            `insert into agent_runs (id, tenant_id, organization_id, agent_id, source, workflow_instance_id, status, input, output, completed_at, created_at, updated_at)
             values ($1, $2, $3, 'qa-tandem-agent', 'runtime', $4, 'completed', $5::jsonb, $6::jsonb, now(), now(), now())`,
            [
              ctrlRunId,
              org.tenantId,
              org.id,
              ctrlWfId,
              JSON.stringify({ prompt: `Control ${control.marker}` }),
              JSON.stringify({ summary: `Control output ${control.marker}` }),
            ],
          )
          if (ctrlRunArtifactId && ctrlRunArtifactS3Key) {
            const ctrlArtifactPayload = Buffer.from(`control-artifact-${control.marker}`, 'utf8')
            await c.query(
              `insert into agent_run_artifacts (id, tenant_id, organization_id, run_id, file_name, mime_type, file_size, sha256, storage_key, caption, source, created_at)
               values ($1, $2, $3, $4, $5, 'text/plain', $6, $7, $8, $9, 'agent_output', now())`,
              [
                ctrlRunArtifactId,
                org.tenantId,
                org.id,
                ctrlRunId,
                `control-artifact-${controlSuffix}.txt`,
                ctrlArtifactPayload.length,
                createHash('sha256').update(ctrlArtifactPayload).digest('hex'),
                ctrlRunArtifactS3Key,
                `Control artifact ${control.marker}`,
              ],
            )
          }
          await c.query(
            `insert into agent_delegation_grants (id, tenant_id, organization_id, agent_principal_id, agent_user_id, delegator_user_id, scopes, created_at, updated_at)
             values ($1, $2, $3, $4, $5, $6, '["agent_orchestrator.agents.run"]'::jsonb, now(), now())`,
            [ctrlGrantId, org.tenantId, org.id, randomUUID(), randomUUID(), control.staffUserId],
          )
        })

        cleanup.unshift(() =>
          withClient(async (c) => {
            if (contextBundleId) await c.query('delete from agent_context_bundles where id = $1', [contextBundleId])
            const artifactIds = [runArtifactId, ctrlRunArtifactId].filter((id): id is string => Boolean(id))
            if (artifactIds.length > 0) {
              await c.query('delete from agent_run_artifacts where id = any($1::uuid[])', [artifactIds])
            }
            await c.query('delete from agent_corrections where id = $1', [correctionId])
            await c.query('delete from agent_proposals where id = $1', [proposalId])
            await c.query('delete from agent_runs where id in ($1, $2)', [runId, ctrlRunId])
            await c.query('delete from process_instances where id in ($1, $2)', [procId, ctrlProcId])
            await c.query('delete from agent_delegation_grants where id in ($1, $2)', [grantId, ctrlGrantId])
          }),
        )
        seededModules.push({
          moduleId: 'agent_orchestrator',
          classIds: ['agent_orchestrator.runs', 'agent_orchestrator.delegations'],
          expectedExportSections: [
            'process_instances',
            'agent_runs',
            'agent_proposals',
            'agent_corrections',
            'agent_delegation_grants',
          ],
          writePath: 'sql_fallback',
          note: s3Emulator
            ? 'Agent execution/delegation grants require live LLM/JWT-bearer runtime; seeded full terminal process tree (process_instances, agent_runs, agent_proposals, agent_corrections, agent_run_artifacts, agent_context_bundles, agent_delegation_grants) + 3 derived S3 store objects + positive control via SQL/disposable S3 emulator'
            : 'Agent execution and delegation grants require live agent runtime/JWT-bearer IdP; seeded full terminal process tree + agent_delegation_grants + positive control via SQL',
        })
      })(),
    )
  }

  if (enabledSet.has('marketing_automation')) {
    optInPromises.push(
      (async () => {
        const campaignId = randomUUID()
        const campaignRunId = randomUUID()
        const prefId = randomUUID()
        const watchId = randomUUID()
        const scoreId = randomUUID()
        const refCodeId = randomUUID()
        const refRedeemId = randomUUID()
        const surveyId = randomUUID()
        const sendId = randomUUID()
        const sendEventId = randomUUID()
        const consentId = randomUUID()
        const consentEventId = randomUUID()

        const ctrlPrefId = randomUUID()
        const ctrlWatchId = randomUUID()
        const ctrlSendId = randomUUID()
        const ctrlConsentId = randomUUID()

        ids.marketingContactPrefId = prefId
        ids.marketingProductWatchId = watchId
        ids.marketingScoreEntryId = scoreId
        ids.marketingReferralCodeId = refCodeId
        ids.marketingReferralRedemptionId = refRedeemId
        ids.marketingSurveyPromptId = surveyId
        ids.marketingMessageSendId = sendId
        ids.marketingMessageSendEventId = sendEventId
        ids.marketingConsentId = consentId
        ids.marketingConsentEventId = consentEventId
        ids.controlMarketingPrefId = ctrlPrefId
        ids.controlMarketingWatchId = ctrlWatchId
        ids.controlMarketingSendId = ctrlSendId
        ids.controlMarketingConsentId = ctrlConsentId

        await withClient(async (c) => {
          // Deleted on erasure
          await c.query(
            `insert into marketing_contact_preferences (id, organization_id, tenant_id, subject_entity_id, max_per_week, locale, source, created_at, updated_at)
             values ($1, $2, $3, $4, 2, 'en', 'portal', now(), now())`,
            [prefId, org.id, org.tenantId, target.personId],
          )
          await c.query(
            `insert into marketing_product_watches (id, organization_id, tenant_id, subject_entity_id, sku, currency_code, notified_count, created_at, updated_at)
             values ($1, $2, $3, $4, $5, 'EUR', 0, now(), now())`,
            [watchId, org.id, org.tenantId, target.personId, `SKU-${suffix}`],
          )
          await c.query(
            `insert into marketing_customer_score_entries (id, organization_id, tenant_id, subject_entity_id, points, reason, source, occurred_at, created_at)
             values ($1, $2, $3, $4, 25, $5, 'manual', now(), now())`,
            [scoreId, org.id, org.tenantId, target.personId, `Lead score ${target.marker}`],
          )
          await c.query(
            `insert into marketing_referral_codes (id, organization_id, tenant_id, referrer_entity_id, code, created_at, updated_at)
             values ($1, $2, $3, $4, $5, now(), now())`,
            [refCodeId, org.id, org.tenantId, target.personId, `REF-${suffix.toUpperCase()}`],
          )
          await c.query(
            `insert into marketing_referral_redemptions (id, organization_id, tenant_id, code_id, referrer_entity_id, status, created_at)
             values ($1, $2, $3, $4, $5, 'pending', now())`,
            [refRedeemId, org.id, org.tenantId, refCodeId, target.personId],
          )
          await c.query(
            `insert into marketing_survey_prompts (id, organization_id, tenant_id, subject_entity_id, campaign_id, run_id, step_id, question, score, comment, asked_at)
             values ($1, $2, $3, $4, $5, $6, 'nps-1', 'How likely are you to recommend us?', 9, $7, now())`,
            [surveyId, org.id, org.tenantId, target.personId, campaignId, campaignRunId, `Survey comment ${target.marker}`],
          )
          // Anonymized on erasure (subject_entity_id=null, suppression_reason=null, link_url=null)
          await c.query(
            `insert into marketing_message_sends (id, organization_id, tenant_id, campaign_id, run_id, step_id, subject_entity_id, channel, status, suppression_reason, sent_at, created_at, updated_at)
             values ($1, $2, $3, $4, $5, 'send-1', $6, 'email', 'sent', $7, now(), now(), now())`,
            [sendId, org.id, org.tenantId, campaignId, campaignRunId, target.personId, `Note ${target.marker}`],
          )
          await c.query(
            `insert into marketing_message_send_events (id, organization_id, tenant_id, campaign_id, run_id, step_id, send_id, type, link_url, occurred_at, created_at)
             values ($1, $2, $3, $4, $5, 'send-1', $6, 'clicked', $7, now(), now())`,
            [sendEventId, org.id, org.tenantId, campaignId, campaignRunId, sendId, `https://shop.example.invalid/click/${target.marker}`],
          )
          // Legally retained on erasure (independent_evidence)
          await c.query(
            `insert into marketing_consents (id, organization_id, tenant_id, subject_entity_id, channel, state, reason, source, created_at, updated_at)
             values ($1, $2, $3, $4, 'email', 'subscribed', 'double_opt_in', 'customer', now(), now())`,
            [consentId, org.id, org.tenantId, target.personId],
          )
          await c.query(
            `insert into marketing_consent_events (id, organization_id, tenant_id, subject_entity_id, channel, state, reason, source, occurred_at)
             values ($1, $2, $3, $4, 'email', 'subscribed', 'double_opt_in', 'customer', now())`,
            [consentEventId, org.id, org.tenantId, target.personId],
          )

          // Positive control marketing rows (must survive target erasure untouched)
          await c.query(
            `insert into marketing_contact_preferences (id, organization_id, tenant_id, subject_entity_id, max_per_week, locale, source, created_at, updated_at)
             values ($1, $2, $3, $4, 3, 'de', 'portal', now(), now())`,
            [ctrlPrefId, org.id, org.tenantId, control.personId],
          )
          await c.query(
            `insert into marketing_product_watches (id, organization_id, tenant_id, subject_entity_id, sku, currency_code, notified_count, created_at, updated_at)
             values ($1, $2, $3, $4, $5, 'EUR', 0, now(), now())`,
            [ctrlWatchId, org.id, org.tenantId, control.personId, `SKU-CTRL-${controlSuffix}`],
          )
          await c.query(
            `insert into marketing_message_sends (id, organization_id, tenant_id, subject_entity_id, channel, status, sent_at, created_at, updated_at)
             values ($1, $2, $3, $4, 'email', 'sent', now(), now(), now())`,
            [ctrlSendId, org.id, org.tenantId, control.personId],
          )
          await c.query(
            `insert into marketing_consents (id, organization_id, tenant_id, subject_entity_id, channel, state, source, created_at, updated_at)
             values ($1, $2, $3, $4, 'email', 'subscribed', 'customer', now(), now())`,
            [ctrlConsentId, org.id, org.tenantId, control.personId],
          )
        })
        cleanup.unshift(() =>
          withClient(async (c) => {
            await c.query('delete from marketing_message_send_events where id = $1', [sendEventId])
            await c.query('delete from marketing_message_sends where id in ($1, $2)', [sendId, ctrlSendId])
            await c.query('delete from marketing_survey_prompts where id = $1', [surveyId])
            await c.query('delete from marketing_referral_redemptions where id = $1', [refRedeemId])
            await c.query('delete from marketing_referral_codes where id = $1', [refCodeId])
            await c.query('delete from marketing_customer_score_entries where id = $1', [scoreId])
            await c.query('delete from marketing_contact_preferences where id in ($1, $2)', [prefId, ctrlPrefId])
            await c.query('delete from marketing_product_watches where id in ($1, $2)', [watchId, ctrlWatchId])
            await c.query('delete from marketing_consent_events where id = $1', [consentEventId])
            await c.query('delete from marketing_consents where id in ($1, $2)', [consentId, ctrlConsentId])
          }),
        )
        seededModules.push({
          moduleId: 'marketing_automation',
          classIds: ['marketing_automation.contacts'],
          expectedExportSections: [
            'marketing_consents',
            'marketing_consent_events',
            'marketing_contact_preferences',
            'marketing_customer_score_entries',
            'marketing_product_watches',
            'marketing_referral_codes',
            'marketing_referral_redemptions',
            'marketing_message_sends',
            'marketing_message_send_events',
            'marketing_survey_prompts',
          ],
          writePath: 'sql_fallback',
          note: 'marketing_automation Phase 1a has no HTTP API routes yet; seeded all 10 exportable subject tables + positive controls via SQL',
        })
      })(),
    )
  }

  await Promise.all(optInPromises)
  const formsStarted = await formsStartPromise

  // Optionally kick synchronous fulltext reindex while waiting out any remaining Forms autosave window
  const searchReindexPromise = apiRequestWithSelectedOrg(request, 'POST', '/api/search/reindex', {
    token: superToken,
    selectedOrgId: org.id,
    data: { action: 'reindex', entityId: 'customers:customer_person_profile', useQueue: false },
  }).catch(() => undefined)

  // Finish Forms autosave + submit once the 5s autosave window has elapsed
  const remainingAutosaveWaitMs = AUTOSAVE_MIN_INTERVAL_MS + 500 - (Date.now() - formsStarted.startedAt)
  if (remainingAutosaveWaitMs > 0) {
    await new Promise((resolveWait) => setTimeout(resolveWait, remainingAutosaveWaitMs))
  }

  const saveAndSubmitPublic = async (
    started: { submissionId: string; revisionId: string; accessToken: string; ip: string },
    answers: { fullName: string; notes: string },
  ) =>
    withCredentialIsolatedRequest(async (anonymous) => {
      const saveRes = await anonymous.patch(`/api/forms/public/submissions/${started.submissionId}`, {
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': started.ip,
          Authorization: `Bearer ${started.accessToken}`,
        },
        data: {
          base_revision_id: started.revisionId,
          patch: { full_name: answers.fullName, notes: answers.notes },
        },
      })
      const saved = await readJsonSafe<{ revision?: { id?: string }; access_token?: string }>(saveRes)
      expect(
        saveRes.status(),
        `PATCH /api/forms/public/submissions/${started.submissionId} failed: ${JSON.stringify(saved)}`,
      ).toBe(200)
      const rev2Id = saved?.revision?.id ?? ''
      expect(rev2Id).toBeTruthy()
      const activeToken = saved?.access_token ?? started.accessToken

      const submitRes = await anonymous.post(`/api/forms/public/submissions/${started.submissionId}/submit`, {
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': started.ip,
          Authorization: `Bearer ${activeToken}`,
        },
        data: { base_revision_id: rev2Id },
      })
      expect(submitRes.status(), `POST /api/forms/public/submissions/${started.submissionId}/submit failed`).toBe(200)
      return { lastRevisionId: rev2Id, accessToken: activeToken }
    })

  const saveAndSubmitPortal = async (
    started: { submissionId: string; revisionId: string; cookies: Record<string, string> },
    answers: { fullName: string; notes: string },
  ) => {
    const saveRes = await portalCall(request, 'PATCH', `/api/forms/form-submissions/${started.submissionId}`, {
      cookies: started.cookies,
      data: {
        base_revision_id: started.revisionId,
        patch: { full_name: answers.fullName, notes: answers.notes },
      },
    })
    const saved = await readJsonSafe<{ revision?: { id?: string } }>(saveRes)
    expect(
      saveRes.status(),
      `PATCH /api/forms/form-submissions/${started.submissionId} failed: ${JSON.stringify(saved)}`,
    ).toBe(200)
    const rev2Id = saved?.revision?.id ?? ''
    expect(rev2Id).toBeTruthy()

    const submitRes = await portalCall(request, 'POST', `/api/forms/form-submissions/${started.submissionId}/submit`, {
      cookies: started.cookies,
      data: { base_revision_id: rev2Id },
    })
    expect(submitRes.status(), `POST /api/forms/form-submissions/${started.submissionId}/submit failed`).toBe(200)
  }

  const [targetPublicFinal] = await Promise.all([
    saveAndSubmitPublic(formsStarted.targetPublicStart, {
      fullName: `Tandem Public ${target.marker}`,
      notes: `Tandem public note ${target.email}`,
    }),
    saveAndSubmitPublic(formsStarted.controlPublicStart, {
      fullName: `Control Public ${control.marker}`,
      notes: `Control public note ${control.email}`,
    }),
    saveAndSubmitPortal(formsStarted.targetPortalStart, {
      fullName: `Tandem Portal ${target.marker}`,
      notes: `Tandem portal note ${target.email}`,
    }),
    saveAndSubmitPortal(formsStarted.controlPortalStart, {
      fullName: `Control Portal ${control.marker}`,
      notes: `Control portal note ${control.email}`,
    }),
    searchReindexPromise,
  ])

  ids.formPublicLastRevisionId = targetPublicFinal.lastRevisionId
  ids.formPublicAccessToken = targetPublicFinal.accessToken

  seededModules.push({
    moduleId: 'forms',
    classIds: ['forms.submissions'],
    expectedExportSections: ['submissions', 'revisions', 'actors', 'invitations', 'access_audits'],
    writePath: 'api',
  })

  if (strictClosure) {
    for (const moduleId of [...officialModulesRegistry.activated, 'example']) {
      expect(
        seededModules.some((fixture) =>
          fixture.moduleId === moduleId && fixture.classIds.length > 0 && fixture.expectedExportSections.length > 0,
        ),
        `Strict closure requires an export and erasure fixture for "${moduleId}"`,
      ).toBe(true)
    }
  }

  return {
    org,
    enabledModules,
    officialModulesRegistry,
    s3Emulator,
    target,
    control: {
      identity: control,
      ...ctrlDomain,
    },
    seededModules,
    customFieldKey,
    partitionCode,
    s3PartitionCode,
    ids,
    cleanup,
  }
}

export function getTargetSubjects(target: TandemSubjectIdentity) {
  return [
    { kind: 'customers:person', id: target.personId, maskedLabel: 'T*** P***' },
    { kind: 'customer_accounts:user', id: target.portalUserId, maskedLabel: 'T*** U***' },
    { kind: 'auth:user', id: target.staffUserId, maskedLabel: 'T*** S***' },
    { kind: 'staff:team_member', id: target.teamMemberId, maskedLabel: 'T*** M***' },
  ]
}

export function getTargetIdentifiers(target: TandemSubjectIdentity) {
  return [
    { kind: 'email', value: target.email },
    { kind: 'phone', value: target.phone },
  ]
}
