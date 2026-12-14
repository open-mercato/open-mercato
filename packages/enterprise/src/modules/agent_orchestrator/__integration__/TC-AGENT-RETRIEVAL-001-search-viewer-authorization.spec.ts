import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import {
  deleteAttachmentIfExists,
  deleteAttachmentPartitionIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'

export const integrationMeta = {
  dependsOnModules: ['agent_orchestrator', 'attachments', 'documents', 'search'],
}

/**
 * TC-AGENT-RETRIEVAL-001: Agent Orchestrator ContextResolver retrieval authorization boundary.
 *
 * Exercises the real SearchService, real attachments `filterVisibleDocumentSections` visibility
 * hook (+ documents owner access resolver), real RBAC service, and real ContextResolverImpl
 * (`retrieve()` and `assemble()`) against live PostgreSQL.
 *
 * Covers:
 * - allowed attachment section in the caller's organization,
 * - same-organization private document-owned section the viewer cannot read,
 * - attachment section in another organization,
 * - omitted viewer (fail-closed),
 * - coarse entity ACL narrowing (caller without `attachments.view`),
 * - `runAs` narrowing under `toolAcl: 'intersect'` (superadmin clamped to narrow principal).
 */

const SECTION_ENTITY = 'attachments:attachment_document_section'
const TEST_TIMEOUT_MS = 360_000
const POLL_TIMEOUT_MS = 120_000
const POLL_INTERVALS_MS = [1_000, 2_000, 3_000]
const TERMINAL_STATUSES = new Set(['completed', 'partial', 'skipped', 'failed'])
const FIXTURE_PASSWORD = 'QaRetrieval1!Pass'

type StructureBody = {
  extraction?: { id?: string; status?: string } | null
}

type SectionsBody = {
  items?: Array<{ id: string; numberLabel?: string | null; heading?: string | null; citation?: string }>
}

type SearchHit = {
  entityId?: string
  recordId?: string
  presenter?: { title?: string; subtitle?: string } | null
}

async function loadAppRuntime() {
  return withNextRuntime(async () => {
    const { bootstrapFromAppRoot } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    await bootstrapFromAppRoot(resolveAppRoot())
    const [{ createRequestContainer }, { ContextResolverImpl }, { registerContextModule, retrievalProvenance }] =
      await Promise.all([
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
          '@open-mercato/shared/lib/di/container',
        ),
        importFromAppRuntime<
          typeof import('@open-mercato/enterprise/modules/agent_orchestrator/lib/context/contextResolver')
        >('@open-mercato/enterprise/modules/agent_orchestrator/lib/context/contextResolver'),
        importFromAppRuntime<
          typeof import('@open-mercato/enterprise/modules/agent_orchestrator/lib/context/registry')
        >('@open-mercato/enterprise/modules/agent_orchestrator/lib/context/registry'),
      ])
    return {
      createRequestContainer,
      ContextResolverImpl,
      registerContextModule,
      retrievalProvenance,
    }
  })
}

function buildSectionFixtureText(sharedToken: string, headingMarker: string): string {
  return [
    'Part 230 Retrieval Authorization Fixtures',
    'General fixture overview.',
    `§ 230.101 ${headingMarker}`,
    `The retrieval authorization marker ${sharedToken} appears in ${headingMarker} and must honor attachment visibility rules.`,
  ].join('\n\n')
}

async function createIndexedPartition(
  request: APIRequestContext,
  token: string,
  code: string,
  title: string,
): Promise<{ id: string; code: string } | null> {
  const response = await apiRequest(request, 'POST', '/api/attachments/partitions', {
    token,
    data: {
      code,
      title,
      isPublic: false,
      requiresOcr: false,
      extractDocumentStructure: true,
      indexDocumentSections: true,
    },
  })
  if (response.status() === 403) return null
  expect(response.status(), `POST /api/attachments/partitions (${code}) should return 201`).toBe(201)
  const body = await readJsonSafe<{ item?: { id?: string } }>(response)
  return { id: expectId(body?.item?.id, 'partition id'), code }
}

async function waitForExtractionAndReadSection(
  request: APIRequestContext,
  token: string,
  attachmentId: string,
): Promise<{ id: string; citation: string }> {
  await drainIntegrationQueue('events')
  await drainIntegrationQueue('attachments-document-structure')

  const deadline = Date.now() + POLL_TIMEOUT_MS
  let lastStatus = 'none'
  while (Date.now() < deadline) {
    const res = await apiRequest(
      request,
      'GET',
      `/api/attachments/structure/${encodeURIComponent(attachmentId)}?maxDepth=8`,
      { token },
    )
    expect(res.status(), 'GET attachment structure should return 200').toBe(200)
    const body = await readJsonSafe<StructureBody>(res)
    const status = body?.extraction?.status ?? 'none'
    lastStatus = status
    if (TERMINAL_STATUSES.has(status)) {
      expect(status, `extraction for ${attachmentId} should complete`).toBe('completed')
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  expect(lastStatus, `extraction for ${attachmentId} timed out`).toBe('completed')

  const sectionsRes = await apiRequest(
    request,
    'GET',
    `/api/attachments/structure/${encodeURIComponent(attachmentId)}/sections?numberLabel=230.101&includeText=false`,
    { token },
  )
  expect(sectionsRes.status(), 'GET attachment sections should return 200').toBe(200)
  const sectionsBody = await readJsonSafe<SectionsBody>(sectionsRes)
  expect(sectionsBody?.items?.length, 'clause §230.101 should be extracted').toBe(1)
  const section = sectionsBody!.items![0]
  return { id: expectId(section.id, 'section id'), citation: String(section.citation ?? '') }
}

async function waitForSectionsIndexed(
  request: APIRequestContext,
  token: string,
  query: string,
  expectedSectionIds: string[],
): Promise<void> {
  const params = new URLSearchParams({
    q: query,
    limit: '100',
    entityTypes: SECTION_ENTITY,
    strategies: 'tokens',
  })
  await drainIntegrationQueue('attachments-document-structure')
  await expect
    .poll(
      async () => {
        const res = await apiRequest(request, 'GET', `/api/search/search?${params.toString()}`, { token })
        if (res.status() !== 200) return `status:${res.status()}`
        const body = await readJsonSafe<{ results?: SearchHit[] }>(res)
        const found = new Set(
          (body?.results ?? [])
            .filter((item) => item.entityId === SECTION_ENTITY)
            .map((item) => item.recordId),
        )
        const missing = expectedSectionIds.filter((id) => !found.has(id))
        return missing.length === 0 ? 'ready' : `missing:${missing.join(',')}`
      },
      {
        message: `expected sections ${expectedSectionIds.join(', ')} to be indexed for "${query}"`,
        timeout: POLL_TIMEOUT_MS,
        intervals: POLL_INTERVALS_MS,
      },
    )
    .toBe('ready')
}

async function createScopedUser(
  request: APIRequestContext,
  superadminToken: string,
  input: { tenantId: string; organizationId: string; label: string; features: string[]; stamp: string },
  cleanups: Array<() => Promise<unknown>>,
): Promise<{ userId: string; roleId: string; token: string }> {
  const roleName = `QA AO Retr ${input.label} ${input.stamp}`
  const roleId = await createRoleFixture(request, superadminToken, {
    tenantId: input.tenantId,
    name: roleName,
  })
  cleanups.push(() => deleteRoleIfExists(request, superadminToken, roleId))
  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features: input.features,
    organizations: [input.organizationId],
  })
  const email = `qa-ao-retr-${input.label}-${input.stamp}@test.invalid`
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password: FIXTURE_PASSWORD,
    organizationId: input.organizationId,
    roles: [roleName],
  })
  cleanups.push(() => deleteUserIfExists(request, superadminToken, userId))
  const token = await getAuthToken(request, email, FIXTURE_PASSWORD)
  return { userId, roleId, token }
}

test.describe('TC-AGENT-RETRIEVAL-001: ContextResolver search viewer authorization boundary', () => {
  test('enforces live search visibility, org isolation, and runAs ACL intersection in retrieve() and assemble()', async ({
    request,
  }) => {
    test.setTimeout(TEST_TIMEOUT_MS)

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminCtx = getTokenScope(adminToken)
    const superadminCtx = getTokenScope(superadminToken)
    const tenantId = expectId(adminCtx.tenantId, 'admin tenantId')
    const orgAId = expectId(adminCtx.organizationId, 'admin organizationId')
    const adminUserId = expectId(adminCtx.userId, 'admin userId')
    const superadminUserId = expectId(superadminCtx.userId, 'superadmin userId')

    const probe = await apiRequest(request, 'GET', `/api/search/search?q=probe&limit=1&entityTypes=${SECTION_ENTITY}`, {
      token: adminToken,
    })
    test.skip(probe.status() === 404 || probe.status() === 503, `search API unavailable (status ${probe.status()})`)
    expect(probe.status(), 'admin should be allowed to call search API').toBe(200)

    const stamp = `${Date.now()}${randomUUID().replace(/-/g, '').slice(0, 6)}`
    const sharedToken = `qaaoretrieval${stamp}`
    const allowedMarker = `AllowedLibrary${stamp}`
    const privateMarker = `PrivateOwner${stamp}`
    const otherOrgMarker = `OtherOrgSecret${stamp}`
    const allowedFileName = `${stamp}-allowed.txt`
    const privateFileName = `${stamp}-private.txt`
    const otherOrgFileName = `${stamp}-otherorg.txt`

    const cleanups: Array<() => Promise<unknown>> = []
    const createdBundleIds: string[] = []
    let requestContainer: { dispose?: () => Promise<void> } | null = null

    try {
      // 1. Create opted-in partition in Org A
      const orgAPartition = await createIndexedPartition(
        request,
        adminToken,
        `qa_ao_retr_a_${stamp}`,
        `QA AO Retrieval Org A ${stamp}`,
      )
      test.skip(!orgAPartition, 'attachment partitions are locked by the environment; section indexing cannot be enabled')
      cleanups.push(() => deleteAttachmentPartitionIfExists(request, adminToken, orgAPartition!.id))

      // 2. Create a private document in Org A owned by admin
      const docRes = await apiRequest(request, 'POST', '/api/documents', {
        token: adminToken,
        data: { title: `QA AO Retrieval Private ${stamp}`, folderId: null },
      })
      test.skip(docRes.status() === 404, 'documents module unavailable')
      expect(docRes.status(), 'POST /api/documents should return 201').toBe(201)
      const privateDocumentId = expectId((await readJsonSafe<{ id?: string }>(docRes))?.id, 'private document id')
      cleanups.push(() =>
        apiRequest(request, 'DELETE', `/api/documents/${encodeURIComponent(privateDocumentId)}`, {
          token: adminToken,
        }).catch(() => undefined),
      )

      // 3. Create Org B + Org B manager + Org B opted-in partition
      const orgBId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA AO Retrieval Org B ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgBId))

      const orgBManager = await createScopedUser(
        request,
        superadminToken,
        {
          tenantId,
          organizationId: orgBId,
          label: 'orgb',
          features: ['attachments.*', 'search.view'],
          stamp,
        },
        cleanups,
      )
      const orgBPartition = await createIndexedPartition(
        request,
        orgBManager.token,
        `qa_ao_retr_b_${stamp}`,
        `QA AO Retrieval Org B ${stamp}`,
      )
      test.skip(!orgBPartition, 'Org B partition creation blocked by environment')
      cleanups.push(() => deleteAttachmentPartitionIfExists(request, orgBManager.token, orgBPartition!.id))

      // 4. Upload all three attachments (allowed Org A library, private Org A document, Org B library)
      const allowedAttachment = await uploadAttachmentFixture(request, adminToken, {
        entityId: 'attachments:library',
        recordId: randomUUID(),
        partitionCode: orgAPartition!.code,
        fileName: allowedFileName,
        mimeType: 'text/plain',
        buffer: Buffer.from(buildSectionFixtureText(sharedToken, allowedMarker), 'utf8'),
      })
      cleanups.push(() => deleteAttachmentIfExists(request, adminToken, allowedAttachment.id))

      const privateAttachment = await uploadAttachmentFixture(request, adminToken, {
        entityId: 'documents:document',
        recordId: privateDocumentId,
        partitionCode: orgAPartition!.code,
        fileName: privateFileName,
        mimeType: 'text/plain',
        buffer: Buffer.from(buildSectionFixtureText(sharedToken, privateMarker), 'utf8'),
      })
      cleanups.push(() => deleteAttachmentIfExists(request, adminToken, privateAttachment.id))

      const otherOrgAttachment = await uploadAttachmentFixture(request, orgBManager.token, {
        entityId: 'attachments:library',
        recordId: randomUUID(),
        partitionCode: orgBPartition!.code,
        fileName: otherOrgFileName,
        mimeType: 'text/plain',
        buffer: Buffer.from(buildSectionFixtureText(sharedToken, otherOrgMarker), 'utf8'),
      })
      cleanups.push(() => deleteAttachmentIfExists(request, orgBManager.token, otherOrgAttachment.id))

      // 5. Extract structure & verify all 3 sections are indexed in live search
      const allowedSection = await waitForExtractionAndReadSection(request, adminToken, allowedAttachment.id)
      const privateSection = await waitForExtractionAndReadSection(request, adminToken, privateAttachment.id)
      const otherOrgSection = await waitForExtractionAndReadSection(request, orgBManager.token, otherOrgAttachment.id)

      await waitForSectionsIndexed(request, adminToken, sharedToken, [allowedSection.id, privateSection.id])
      await waitForSectionsIndexed(request, orgBManager.token, sharedToken, [otherOrgSection.id])

      // 6. Create Org A scoped users + narrow runAs principals
      const readerUser = await createScopedUser(
        request,
        superadminToken,
        {
          tenantId,
          organizationId: orgAId,
          label: 'reader',
          features: ['search.view', 'attachments.view'],
          stamp,
        },
        cleanups,
      )
      const noAttachUser = await createScopedUser(
        request,
        superadminToken,
        {
          tenantId,
          organizationId: orgAId,
          label: 'noattach',
          features: ['search.view', 'customers.deals.view'],
          stamp,
        },
        cleanups,
      )
      const narrowRunAsReader = await createScopedUser(
        request,
        superadminToken,
        {
          tenantId,
          organizationId: orgAId,
          label: 'runas-reader',
          features: ['attachments.view'],
          stamp,
        },
        cleanups,
      )
      const narrowRunAsNoAttach = await createScopedUser(
        request,
        superadminToken,
        {
          tenantId,
          organizationId: orgAId,
          label: 'runas-noattach',
          features: ['customers.deals.view'],
          stamp,
        },
        cleanups,
      )

      // Confirm live attachment file-open boundary matches expected fixture permissions
      const readerAllowedRes = await apiRequest(
        request,
        'GET',
        `/api/attachments/file/${encodeURIComponent(allowedAttachment.id)}`,
        { token: readerUser.token },
      )
      expect(readerAllowedRes.status(), 'reader should open Org A library attachment').toBe(200)
      const readerPrivateRes = await apiRequest(
        request,
        'GET',
        `/api/attachments/file/${encodeURIComponent(privateAttachment.id)}`,
        { token: readerUser.token },
      )
      expect([403, 404], 'reader must be denied Org A private document attachment').toContain(readerPrivateRes.status())

      // 7. Bootstrap live app DI container and exercise ContextResolverImpl.retrieve() + assemble()
      const { createRequestContainer, ContextResolverImpl, registerContextModule, retrievalProvenance } =
        await loadAppRuntime()

      const container = await withNextRuntime(() => createRequestContainer())
      requestContainer = container
      const em = container.resolve<EntityManager>('em')
      const resolver = new ContextResolverImpl(container)

      // Capability name equals sharedToken so assemble() queries sharedToken automatically.
      registerContextModule({
        capability: sharedToken,
        sources: [
          {
            kind: 'retrieval',
            tier: 'optional',
            entityType: SECTION_ENTITY,
            entityTypes: [SECTION_ENTITY],
            priority: 10,
            fields: [],
            limit: 20,
            provenance: retrievalProvenance(),
          },
        ],
      })

      const runCheck = async (
        label: string,
        viewerContext: Parameters<typeof resolver.retrieve>[2]['viewerContext'],
      ) => {
        const snippets = await resolver.retrieve(em.fork(), sharedToken, {
          tenantId,
          organizationId: orgAId,
          capability: sharedToken,
          ...(viewerContext ? { viewerContext } : {}),
        })
        const assembled = await resolver.assemble(em.fork(), {
          tenantId,
          organizationId: orgAId,
          agentRunId: randomUUID(),
          capability: sharedToken,
          budget: 8000,
          ...(viewerContext ? { viewerContext } : {}),
        })
        if (assembled.bundle?.id) createdBundleIds.push(assembled.bundle.id)
        const serialized = JSON.stringify({ snippets, assembled })
        return { label, snippets, assembled, serialized }
      }

      const loc = (sectionId: string) => `${SECTION_ENTITY}:${sectionId}`

      // Case A: Omitted viewerContext -> fail-closed (0 hits, no IDs or snippets)
      const omitted = await runCheck('omitted viewer', undefined)
      expect(omitted.snippets, 'omitted viewer retrieve() must fail closed').toEqual([])
      expect(omitted.assembled.citableSources, 'omitted viewer assemble() must fail closed').toEqual([])
      expect(omitted.assembled.untrustedSpans).toEqual([])
      for (const secret of [
        allowedSection.id,
        privateSection.id,
        otherOrgSection.id,
        allowedMarker,
        privateMarker,
        otherOrgMarker,
      ]) {
        expect(omitted.serialized, `omitted viewer must not leak ${secret}`).not.toContain(secret)
      }

      // Case B: Authorized owner (admin in Org A) -> sees both Org A sections, NEVER Org B
      const owner = await runCheck('admin owner', {
        userId: adminUserId,
        invoker: { kind: 'user', userId: adminUserId },
      })
      expect(owner.snippets.map((s) => s.locator).sort()).toEqual(
        [loc(allowedSection.id), loc(privateSection.id)].sort(),
      )
      expect(owner.assembled.citableSources.map((s) => s.locator).sort()).toEqual(
        [loc(allowedSection.id), loc(privateSection.id)].sort(),
      )
      for (const secret of [otherOrgSection.id, otherOrgMarker, otherOrgFileName]) {
        expect(owner.serialized, `owner in Org A must not leak other-org ${secret}`).not.toContain(secret)
      }

      // Case C: Same-org reader (attachments.view only) -> sees ONLY allowed library section
      const reader = await runCheck('same-org reader', {
        userId: readerUser.userId,
        invoker: { kind: 'user', userId: readerUser.userId },
      })
      expect(reader.snippets.map((s) => s.locator)).toEqual([loc(allowedSection.id)])
      expect(reader.snippets[0]?.snippet).toContain(allowedMarker)
      expect(reader.assembled.citableSources.map((s) => s.locator)).toEqual([loc(allowedSection.id)])
      expect(reader.assembled.untrustedSpans.map((s) => s.locator)).toEqual([loc(allowedSection.id)])
      expect(reader.assembled.untrustedSpans[0]?.text).toContain(allowedMarker)
      for (const secret of [
        privateSection.id,
        privateMarker,
        privateFileName,
        otherOrgSection.id,
        otherOrgMarker,
        otherOrgFileName,
      ]) {
        expect(reader.serialized, `same-org reader must not leak ${secret}`).not.toContain(secret)
      }

      // Case D: Caller without attachments.view -> 0 hits (coarse entity ACL narrowing)
      const noAttach = await runCheck('caller without attachments.view', {
        userId: noAttachUser.userId,
        invoker: { kind: 'user', userId: noAttachUser.userId },
      })
      expect(noAttach.snippets).toEqual([])
      expect(noAttach.assembled.citableSources).toEqual([])
      expect(noAttach.assembled.untrustedSpans).toEqual([])
      for (const secret of [
        allowedSection.id,
        privateSection.id,
        otherOrgSection.id,
        allowedMarker,
        privateMarker,
        otherOrgMarker,
      ]) {
        expect(noAttach.serialized, `caller without attachments.view must not leak ${secret}`).not.toContain(secret)
      }

      // Case E: Superadmin + narrow runAs principal (attachments.view only) under toolAcl: 'intersect'
      // Superadmin MUST be clamped to non-superadmin so private Org A doc + Org B doc never leak.
      const superadminNarrowReader = await runCheck('superadmin + narrow runAs reader', {
        userId: superadminUserId,
        invoker: { kind: 'user', userId: superadminUserId },
        runAs: { agentUserId: narrowRunAsReader.userId, onBehalfOfUserId: superadminUserId },
        agentEntry: {
          principal: {
            roleFeatures: ['attachments.view'],
            toolAcl: 'intersect',
          },
        },
      })
      expect(superadminNarrowReader.snippets.map((s) => s.locator)).toEqual([loc(allowedSection.id)])
      expect(superadminNarrowReader.assembled.citableSources.map((s) => s.locator)).toEqual([loc(allowedSection.id)])
      expect(superadminNarrowReader.assembled.untrustedSpans.map((s) => s.locator)).toEqual([loc(allowedSection.id)])
      for (const secret of [
        privateSection.id,
        privateMarker,
        privateFileName,
        otherOrgSection.id,
        otherOrgMarker,
        otherOrgFileName,
      ]) {
        expect(
          superadminNarrowReader.serialized,
          `superadmin + narrow runAs must not escalate to leak ${secret}`,
        ).not.toContain(secret)
      }

      // Case F: Superadmin + narrow runAs principal lacking attachments.view under toolAcl: 'intersect' -> 0 hits
      const superadminNarrowNoAttach = await runCheck('superadmin + narrow runAs without attachments.view', {
        userId: superadminUserId,
        invoker: { kind: 'user', userId: superadminUserId },
        runAs: { agentUserId: narrowRunAsNoAttach.userId, onBehalfOfUserId: superadminUserId },
        agentEntry: {
          principal: {
            roleFeatures: ['customers.deals.view'],
            toolAcl: 'intersect',
          },
        },
      })
      expect(superadminNarrowNoAttach.snippets).toEqual([])
      expect(superadminNarrowNoAttach.assembled.citableSources).toEqual([])
      expect(superadminNarrowNoAttach.assembled.untrustedSpans).toEqual([])
      for (const secret of [
        allowedSection.id,
        privateSection.id,
        otherOrgSection.id,
        allowedMarker,
        privateMarker,
        otherOrgMarker,
      ]) {
        expect(
          superadminNarrowNoAttach.serialized,
          `superadmin + narrow runAs without attachments.view must not leak ${secret}`,
        ).not.toContain(secret)
      }
    } finally {
      if (createdBundleIds.length > 0) {
        await withClient((client) =>
          client.query('delete from agent_context_bundles where id = any($1::uuid[])', [createdBundleIds]),
        ).catch(() => undefined)
      }
      if (requestContainer?.dispose) {
        await requestContainer.dispose().catch(() => undefined)
      }
      for (const cleanup of [...cleanups].reverse()) {
        await cleanup().catch(() => undefined)
      }
    }
  })
})
