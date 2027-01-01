import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'customers'],
}

const ALL_ORGS = '__all__'

const PEOPLE_PATH = '/api/customers/people'
const INTERACTIONS_PATH = '/api/customers/interactions'
const INTERACTION_CANCEL_PATH = '/api/customers/interactions/cancel'
const INTERACTION_COMPLETE_PATH = '/api/customers/interactions/complete'
const LABELS_PATH = '/api/customers/labels'
const LABELS_ASSIGN_PATH = '/api/customers/labels/assign'
const LABELS_UNASSIGN_PATH = '/api/customers/labels/unassign'
const PIPELINES_PATH = '/api/customers/pipelines'
const PIPELINE_STAGES_PATH = '/api/customers/pipeline-stages'
const PIPELINE_STAGES_REORDER_PATH = '/api/customers/pipeline-stages/reorder'
const ADDRESS_FORMAT_PATH = '/api/customers/settings/address-format'
const DICTIONARY_SORT_MODES_PATH = '/api/customers/settings/dictionary-sort-modes'
const STUCK_THRESHOLD_PATH = '/api/customers/settings/stuck-threshold'
const TAGS_PATH = '/api/customers/tags'
const TAGS_ASSIGN_PATH = '/api/customers/tags/assign'
const TAGS_UNASSIGN_PATH = '/api/customers/tags/unassign'

type CleanupState = {
  superadminToken: string | null
  interactions: Array<{ id: string; organizationId: string }>
  stages: Array<{ id: string; organizationId: string }>
  pipelines: Array<{ id: string; organizationId: string }>
  tags: Array<{ id: string; organizationId: string }>
  people: Array<{ id: string; organizationId: string }>
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  )
}

async function createPersonInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  stamp: string,
  suffix: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', PEOPLE_PATH, {
    token,
    selectedOrgId: organizationId,
    data: {
      firstName: 'QA',
      lastName: `Scope${suffix}${stamp}`,
      displayName: `QA Scope ${suffix} ${stamp}`,
    },
  })
  expect(res.status(), `create person in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created person id')
}

async function createInteractionInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  entityId: string,
  title: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', INTERACTIONS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: {
      entityId,
      interactionType: 'call',
      title,
      scheduledAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    },
  })
  expect(res.status(), `create interaction in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created interaction id')
}

async function readInteractionStatus(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  entityId: string,
  interactionId: string,
): Promise<string | null> {
  const res = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `${INTERACTIONS_PATH}?entityId=${encodeURIComponent(entityId)}&limit=50`,
    { token, selectedOrgId: organizationId },
  )
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string; status?: string }> }>(res)
  return body?.items?.find((item) => item.id === interactionId)?.status ?? null
}

async function createPipelineInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  name: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', PIPELINES_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { name },
  })
  expect(res.status(), `create pipeline in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created pipeline id')
}

async function createStageInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  pipelineId: string,
  label: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', PIPELINE_STAGES_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { pipelineId, label },
  })
  expect(res.status(), `create pipeline stage in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created stage id')
}

async function createTagInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  slug: string,
  label: string,
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', TAGS_PATH, {
    token,
    selectedOrgId: organizationId,
    data: { slug, label },
  })
  expect(res.status(), `create tag in ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  return expectId(body?.id, 'created tag id')
}

async function runCleanup(request: APIRequestContext, cleanup: CleanupState): Promise<void> {
  if (!cleanup.superadminToken) return
  const token = cleanup.superadminToken
  for (const item of [...cleanup.interactions].reverse()) {
    await apiRequestWithSelectedOrg(
      request,
      'DELETE',
      `${INTERACTIONS_PATH}?id=${encodeURIComponent(item.id)}`,
      { token, selectedOrgId: item.organizationId },
    ).catch(() => undefined)
  }
  for (const item of [...cleanup.stages].reverse()) {
    await apiRequestWithSelectedOrg(request, 'DELETE', PIPELINE_STAGES_PATH, {
      token,
      selectedOrgId: item.organizationId,
      data: { id: item.id },
    }).catch(() => undefined)
  }
  for (const item of [...cleanup.pipelines].reverse()) {
    await apiRequestWithSelectedOrg(request, 'DELETE', PIPELINES_PATH, {
      token,
      selectedOrgId: item.organizationId,
      data: { id: item.id },
    }).catch(() => undefined)
  }
  for (const item of [...cleanup.tags].reverse()) {
    await apiRequestWithSelectedOrg(
      request,
      'DELETE',
      `${TAGS_PATH}?id=${encodeURIComponent(item.id)}`,
      { token, selectedOrgId: item.organizationId },
    ).catch(() => undefined)
  }
  for (const item of [...cleanup.people].reverse()) {
    await apiRequestWithSelectedOrg(
      request,
      'DELETE',
      `${PEOPLE_PATH}?id=${encodeURIComponent(item.id)}`,
      { token, selectedOrgId: item.organizationId },
    ).catch(() => undefined)
  }
  for (const userId of [...cleanup.userIds].reverse()) {
    await deleteUserIfExists(request, token, userId)
  }
  for (const roleId of [...cleanup.roleIds].reverse()) {
    await deleteRoleIfExists(request, token, roleId)
  }
  for (const orgId of [...cleanup.organizationIds].reverse()) {
    await deleteOrganizationIfExists(request, token, orgId)
  }
}

test.describe('TC-CRM-ACTIONS-SETTINGS-AUTHORIZED-ORG-SCOPE: Authorized organization scope on 13 customers action and settings routes', () => {
  test('enforces cross-org isolation, 422 stale selection, 400 All-orgs, empty-scope fail-closed, and valid Org B success', async ({
    request,
  }) => {
    test.setTimeout(180_000)
    const cleanup: CleanupState = {
      superadminToken: null,
      interactions: [],
      stages: [],
      pipelines: [],
      tags: [],
      people: [],
      userIds: [],
      roleIds: [],
      organizationIds: [],
    }

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const { tenantId } = getTokenContext(superadminToken)
      expectId(tenantId, 'superadmin tenantId')

      const stamp = randomUUID().slice(0, 8)
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA CrmScope OrgA ${stamp}`,
      })
      cleanup.organizationIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA CrmScope OrgB ${stamp}`,
      })
      cleanup.organizationIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA CrmScope OrgC ${stamp}`,
      })
      cleanup.organizationIds.push(orgC)

      // Seed fixtures in Org A
      const personA = await createPersonInOrg(request, superadminToken, orgA, stamp, 'A')
      cleanup.people.push({ id: personA, organizationId: orgA })
      const interactionCancelA = await createInteractionInOrg(request, superadminToken, orgA, personA, `Cancel A ${stamp}`)
      cleanup.interactions.push({ id: interactionCancelA, organizationId: orgA })
      const interactionCompleteA = await createInteractionInOrg(request, superadminToken, orgA, personA, `Complete A ${stamp}`)
      cleanup.interactions.push({ id: interactionCompleteA, organizationId: orgA })
      const pipelineA = await createPipelineInOrg(request, superadminToken, orgA, `Pipeline A ${stamp}`)
      cleanup.pipelines.push({ id: pipelineA, organizationId: orgA })
      const stageA1 = await createStageInOrg(request, superadminToken, orgA, pipelineA, `Stage A1 ${stamp}`)
      cleanup.stages.push({ id: stageA1, organizationId: orgA })
      const stageA2 = await createStageInOrg(request, superadminToken, orgA, pipelineA, `Stage A2 ${stamp}`)
      cleanup.stages.push({ id: stageA2, organizationId: orgA })
      const tagA = await createTagInOrg(request, superadminToken, orgA, `qa-crm-a-${stamp}`, `Tag A ${stamp}`)
      cleanup.tags.push({ id: tagA, organizationId: orgA })

      expect(
        (await apiRequestWithSelectedOrg(request, 'PUT', ADDRESS_FORMAT_PATH, {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { addressFormat: 'street_first' },
        })).status(),
      ).toBe(200)
      expect(
        (await apiRequestWithSelectedOrg(request, 'PUT', STUCK_THRESHOLD_PATH, {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { stuckThresholdDays: 11 },
        })).status(),
      ).toBe(200)
      expect(
        (await apiRequestWithSelectedOrg(request, 'PATCH', DICTIONARY_SORT_MODES_PATH, {
          token: superadminToken,
          selectedOrgId: orgA,
          data: { dictionarySortModes: { statuses: 'label_desc' } },
        })).status(),
      ).toBe(200)

      // Seed fixtures in Org B
      const personB = await createPersonInOrg(request, superadminToken, orgB, stamp, 'B')
      cleanup.people.push({ id: personB, organizationId: orgB })
      const interactionCancelB = await createInteractionInOrg(request, superadminToken, orgB, personB, `Cancel B ${stamp}`)
      cleanup.interactions.push({ id: interactionCancelB, organizationId: orgB })
      const interactionCompleteB = await createInteractionInOrg(request, superadminToken, orgB, personB, `Complete B ${stamp}`)
      cleanup.interactions.push({ id: interactionCompleteB, organizationId: orgB })
      const tagB = await createTagInOrg(request, superadminToken, orgB, `qa-crm-b-${stamp}`, `Tag B ${stamp}`)
      cleanup.tags.push({ id: tagB, organizationId: orgB })

      const customerFeatures = [
        'customers.interactions.view',
        'customers.interactions.manage',
        'customers.activities.view',
        'customers.activities.manage',
        'customers.people.view',
        'customers.people.manage',
        'customers.companies.view',
        'customers.companies.manage',
        'customers.deals.view',
        'customers.deals.manage',
        'customers.pipelines.view',
        'customers.pipelines.manage',
        'customers.settings.manage',
      ]

      const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
        const roleId = await createRoleFixture(request, superadminToken, {
          tenantId,
          name: `qa-crm-scope-${label}-${stamp}`,
        })
        cleanup.roleIds.push(roleId)
        await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
        return roleId
      }

      const createScopedUser = async (label: string, homeOrgId: string, roleIds: string[]) => {
        const email = `qa-crm-scope-${label}-${stamp}@example.com`
        const password = `Aa1!${randomBytes(12).toString('hex')}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
          name: `QA CrmScope ${label}`,
        })
        cleanup.userIds.push(userId)
        const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
        return { userId, token }
      }

      const roleHomeNonCrm = await createScopedRole('home-noncrm', ['directory.organizations.view'], [orgA])
      const roleOrgBCrm = await createScopedRole('orgb-crm', customerFeatures, [orgB])
      const roleEmptyScope = await createScopedRole('empty-crm', customerFeatures, [])

      // userOrgBOnly has home orgA (non-CRM role only) and customers permissions ONLY in orgB.
      const userOrgBOnly = await createScopedUser('orgb-only', orgA, [roleHomeNonCrm, roleOrgBCrm])
      // userOrgBNoHomeRole has home orgA (no role on orgA) and customers permissions ONLY in orgB,
      // so __all__ multi-org list routes resolve strictly to [orgB] without leaking orgA.
      const userOrgBNoHomeRole = await createScopedUser('orgb-no-home', orgA, [roleOrgBCrm])
      const userEmptyScope = await createScopedUser('empty-scope', orgA, [roleEmptyScope])

      // 1. Valid Org B operations succeed across all 13 routes for userOrgBOnly.
      const completeBRes = await apiRequestWithSelectedOrg(request, 'POST', INTERACTION_COMPLETE_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { id: interactionCompleteB },
      })
      expect(completeBRes.status(), 'complete interaction in orgB should return 200').toBe(200)
      expect(await readInteractionStatus(request, superadminToken, orgB, personB, interactionCompleteB)).toBe('done')

      const cancelBRes = await apiRequestWithSelectedOrg(request, 'POST', INTERACTION_CANCEL_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { id: interactionCancelB },
      })
      expect(cancelBRes.status(), 'cancel interaction in orgB should return 200').toBe(200)
      expect(await readInteractionStatus(request, superadminToken, orgB, personB, interactionCancelB)).toBe('canceled')

      const createLabelBRes = await apiRequestWithSelectedOrg(request, 'POST', LABELS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { label: `OrgB Label ${stamp}` },
      })
      expect(createLabelBRes.status(), 'create label in orgB should return 201').toBe(201)
      const labelB = expectId((await readJsonSafe<{ id?: string }>(createLabelBRes))?.id, 'created labelB id')

      const listLabelsBRes = await apiRequestWithSelectedOrg(request, 'GET', LABELS_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(listLabelsBRes.status(), 'list labels in orgB should return 200').toBe(200)
      const listLabelsBBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(listLabelsBRes)
      expect(listLabelsBBody?.items?.some((item) => item.id === labelB)).toBe(true)

      const assignLabelBRes = await apiRequestWithSelectedOrg(request, 'POST', LABELS_ASSIGN_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { labelId: labelB, entityId: personB },
      })
      expect(assignLabelBRes.status(), 'assign label in orgB should return 201').toBe(201)

      const unassignLabelBRes = await apiRequestWithSelectedOrg(request, 'POST', LABELS_UNASSIGN_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { labelId: labelB, entityId: personB },
      })
      expect(unassignLabelBRes.status(), 'unassign label in orgB should return 200').toBe(200)

      const createPipelineBRes = await apiRequestWithSelectedOrg(request, 'POST', PIPELINES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { name: `Pipeline B ${stamp}` },
      })
      expect(createPipelineBRes.status(), 'create pipeline in orgB should return 201').toBe(201)
      const pipelineB = expectId((await readJsonSafe<{ id?: string }>(createPipelineBRes))?.id, 'created pipelineB id')
      cleanup.pipelines.push({ id: pipelineB, organizationId: orgB })

      const listPipelinesBRes = await apiRequestWithSelectedOrg(request, 'GET', PIPELINES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(listPipelinesBRes.status()).toBe(200)
      const listPipelinesBBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(listPipelinesBRes)
      expect(listPipelinesBBody?.items?.some((item) => item.id === pipelineB)).toBe(true)
      expect(listPipelinesBBody?.items?.some((item) => item.id === pipelineA)).toBe(false)

      const updatePipelineBRes = await apiRequestWithSelectedOrg(request, 'PUT', PIPELINES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { id: pipelineB, name: `Pipeline B Updated ${stamp}` },
      })
      expect(updatePipelineBRes.status()).toBe(200)

      const createStageB1Res = await apiRequestWithSelectedOrg(request, 'POST', PIPELINE_STAGES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { pipelineId: pipelineB, label: `Stage B1 ${stamp}` },
      })
      expect(createStageB1Res.status()).toBe(201)
      const stageB1 = expectId((await readJsonSafe<{ id?: string }>(createStageB1Res))?.id, 'stageB1 id')
      cleanup.stages.push({ id: stageB1, organizationId: orgB })

      const createStageB2Res = await apiRequestWithSelectedOrg(request, 'POST', PIPELINE_STAGES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { pipelineId: pipelineB, label: `Stage B2 ${stamp}` },
      })
      expect(createStageB2Res.status()).toBe(201)
      const stageB2 = expectId((await readJsonSafe<{ id?: string }>(createStageB2Res))?.id, 'stageB2 id')
      cleanup.stages.push({ id: stageB2, organizationId: orgB })

      const listStagesBRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${PIPELINE_STAGES_PATH}?pipelineId=${encodeURIComponent(pipelineB)}`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(listStagesBRes.status()).toBe(200)
      const listStagesBBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(listStagesBRes)
      expect(listStagesBBody?.items?.map((item) => item.id)).toEqual([stageB1, stageB2])

      const updateStageB1Res = await apiRequestWithSelectedOrg(request, 'PUT', PIPELINE_STAGES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { id: stageB1, label: `Stage B1 Renamed ${stamp}` },
      })
      expect(updateStageB1Res.status()).toBe(200)

      const reorderStagesBRes = await apiRequestWithSelectedOrg(request, 'POST', PIPELINE_STAGES_REORDER_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { stages: [{ id: stageB2, order: 0 }, { id: stageB1, order: 1 }] },
      })
      expect(reorderStagesBRes.status()).toBe(200)

      const putAddressBRes = await apiRequestWithSelectedOrg(request, 'PUT', ADDRESS_FORMAT_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { addressFormat: 'line_first' },
      })
      expect(putAddressBRes.status()).toBe(200)
      const getAddressBRes = await apiRequestWithSelectedOrg(request, 'GET', ADDRESS_FORMAT_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(getAddressBRes.status()).toBe(200)
      expect(await readJsonSafe<{ addressFormat?: string }>(getAddressBRes)).toEqual({ addressFormat: 'line_first' })

      const patchSortModesBRes = await apiRequestWithSelectedOrg(request, 'PATCH', DICTIONARY_SORT_MODES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { dictionarySortModes: { statuses: 'created_at_asc' } },
      })
      expect(patchSortModesBRes.status()).toBe(200)
      const getSortModesBRes = await apiRequestWithSelectedOrg(request, 'GET', DICTIONARY_SORT_MODES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(getSortModesBRes.status()).toBe(200)
      expect(await readJsonSafe<{ dictionarySortModes?: Record<string, string> }>(getSortModesBRes)).toMatchObject({
        dictionarySortModes: { statuses: 'created_at_asc' },
      })

      const putThresholdBRes = await apiRequestWithSelectedOrg(request, 'PUT', STUCK_THRESHOLD_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { stuckThresholdDays: 25 },
      })
      expect(putThresholdBRes.status()).toBe(200)
      const getThresholdBRes = await apiRequestWithSelectedOrg(request, 'GET', STUCK_THRESHOLD_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(getThresholdBRes.status()).toBe(200)
      expect(await readJsonSafe<{ stuckThresholdDays?: number }>(getThresholdBRes)).toEqual({ stuckThresholdDays: 25 })

      const assignTagBRes = await apiRequestWithSelectedOrg(request, 'POST', TAGS_ASSIGN_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { tagId: tagB, entityId: personB },
      })
      expect(assignTagBRes.status()).toBe(201)

      const unassignTagBRes = await apiRequestWithSelectedOrg(request, 'POST', TAGS_UNASSIGN_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { tagId: tagB, entityId: personB },
      })
      expect(unassignTagBRes.status()).toBe(200)

      // 2. Cross-org isolation: userOrgBOnly cannot read/mutate Org A records or settings.
      const crossOrgTargets: Array<{ method: string; path: string; data?: unknown; allowedStatuses: number[] }> = [
        { method: 'POST', path: INTERACTION_CANCEL_PATH, data: { id: interactionCancelA }, allowedStatuses: [403, 404] },
        { method: 'POST', path: INTERACTION_COMPLETE_PATH, data: { id: interactionCompleteA }, allowedStatuses: [403, 404] },
        { method: 'GET', path: `${LABELS_PATH}?organizationId=${encodeURIComponent(orgA)}`, allowedStatuses: [403] },
        { method: 'POST', path: LABELS_PATH, data: { label: 'Cross Org', organizationId: orgA }, allowedStatuses: [403, 422] },
        { method: 'POST', path: LABELS_ASSIGN_PATH, data: { labelId: labelB, entityId: personA }, allowedStatuses: [403, 404] },
        { method: 'POST', path: LABELS_ASSIGN_PATH, data: { labelId: labelB, entityId: personB, organizationId: orgA }, allowedStatuses: [403, 422] },
        { method: 'POST', path: LABELS_UNASSIGN_PATH, data: { labelId: labelB, entityId: personA }, allowedStatuses: [403, 404] },
        { method: 'POST', path: LABELS_UNASSIGN_PATH, data: { labelId: labelB, entityId: personB, organizationId: orgA }, allowedStatuses: [403, 422] },
        { method: 'PUT', path: PIPELINES_PATH, data: { id: pipelineA, name: 'Tampered' }, allowedStatuses: [403, 404] },
        { method: 'PUT', path: PIPELINES_PATH, data: { id: pipelineB, name: 'Tampered', organizationId: orgA }, allowedStatuses: [403, 404] },
        { method: 'DELETE', path: PIPELINES_PATH, data: { id: pipelineA }, allowedStatuses: [403, 404] },
        { method: 'DELETE', path: PIPELINES_PATH, data: { id: pipelineB, organizationId: orgA }, allowedStatuses: [403, 404] },
        { method: 'PUT', path: PIPELINE_STAGES_PATH, data: { id: stageA1, label: 'Tampered' }, allowedStatuses: [403, 404] },
        { method: 'PUT', path: PIPELINE_STAGES_PATH, data: { id: stageB1, label: 'Tampered', organizationId: orgA }, allowedStatuses: [403, 404] },
        { method: 'DELETE', path: PIPELINE_STAGES_PATH, data: { id: stageA1 }, allowedStatuses: [403, 404] },
        { method: 'DELETE', path: PIPELINE_STAGES_PATH, data: { id: stageB1, organizationId: orgA }, allowedStatuses: [403, 404] },
        { method: 'POST', path: PIPELINE_STAGES_REORDER_PATH, data: { stages: [{ id: stageA1, order: 9 }], organizationId: orgA }, allowedStatuses: [403] },
        { method: 'PUT', path: ADDRESS_FORMAT_PATH, data: { addressFormat: 'line_first', organizationId: orgA }, allowedStatuses: [403] },
        { method: 'PATCH', path: DICTIONARY_SORT_MODES_PATH, data: { dictionarySortModes: { statuses: 'label_asc' }, organizationId: orgA }, allowedStatuses: [403] },
        { method: 'PUT', path: STUCK_THRESHOLD_PATH, data: { stuckThresholdDays: 99, organizationId: orgA }, allowedStatuses: [403] },
        { method: 'POST', path: TAGS_ASSIGN_PATH, data: { tagId: tagA, entityId: personA }, allowedStatuses: [403, 404] },
        { method: 'POST', path: TAGS_ASSIGN_PATH, data: { tagId: tagB, entityId: personB, organizationId: orgA }, allowedStatuses: [403] },
        { method: 'POST', path: TAGS_UNASSIGN_PATH, data: { tagId: tagA, entityId: personA }, allowedStatuses: [403, 404] },
        { method: 'POST', path: TAGS_UNASSIGN_PATH, data: { tagId: tagB, entityId: personB, organizationId: orgA }, allowedStatuses: [403] },
      ]

      for (const attempt of crossOrgTargets) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: attempt.data,
        })
        expect(
          attempt.allowedStatuses,
          `cross-org ${attempt.method} ${attempt.path} returned ${res.status()}`,
        ).toContain(res.status())
      }

      // Selecting unauthorized home orgA or unrelated orgC fails closed (403/422).
      for (const forbiddenOrgId of [orgA, orgC]) {
        const resAddress = await apiRequestWithSelectedOrg(request, 'GET', ADDRESS_FORMAT_PATH, {
          token: userOrgBOnly.token,
          selectedOrgId: forbiddenOrgId,
        })
        expect([403, 422]).toContain(resAddress.status())

        const resPipeline = await apiRequestWithSelectedOrg(request, 'POST', PIPELINES_PATH, {
          token: userOrgBOnly.token,
          selectedOrgId: forbiddenOrgId,
          data: { name: 'Forbidden Org Pipeline' },
        })
        expect([403, 422]).toContain(resPipeline.status())
      }

      // 3. Stale/non-existent selected organization returns 422 organization_selection_invalid
      //    and clears om_selected_org cookie on GET only (never on writes).
      const staleOrgId = randomUUID()
      for (const getPath of [
        LABELS_PATH,
        PIPELINES_PATH,
        PIPELINE_STAGES_PATH,
        ADDRESS_FORMAT_PATH,
        DICTIONARY_SORT_MODES_PATH,
        STUCK_THRESHOLD_PATH,
      ]) {
        const res = await apiRequestWithSelectedOrg(request, 'GET', getPath, {
          token: superadminToken,
          selectedOrgId: staleOrgId,
        })
        expect(res.status(), `stale org GET ${getPath} must return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(res), `stale GET ${getPath} must clear om_selected_org cookie`).toBe(true)
      }

      for (const writeAttempt of [
        { method: 'POST', path: INTERACTION_CANCEL_PATH, data: { id: interactionCancelA } },
        { method: 'POST', path: INTERACTION_COMPLETE_PATH, data: { id: interactionCompleteA } },
        { method: 'POST', path: LABELS_PATH, data: { label: 'Stale Label' } },
        { method: 'POST', path: LABELS_ASSIGN_PATH, data: { labelId: labelB, entityId: personA } },
        { method: 'POST', path: LABELS_UNASSIGN_PATH, data: { labelId: labelB, entityId: personA } },
        { method: 'POST', path: PIPELINES_PATH, data: { name: 'Stale Pipeline' } },
        { method: 'POST', path: PIPELINE_STAGES_PATH, data: { pipelineId: pipelineA, label: 'Stale Stage' } },
        { method: 'POST', path: PIPELINE_STAGES_REORDER_PATH, data: { stages: [{ id: stageA1, order: 0 }] } },
        { method: 'PUT', path: ADDRESS_FORMAT_PATH, data: { addressFormat: 'line_first' } },
        { method: 'PATCH', path: DICTIONARY_SORT_MODES_PATH, data: { dictionarySortModes: { statuses: 'label_asc' } } },
        { method: 'PUT', path: STUCK_THRESHOLD_PATH, data: { stuckThresholdDays: 10 } },
        { method: 'POST', path: TAGS_ASSIGN_PATH, data: { tagId: tagA, entityId: personA } },
        { method: 'POST', path: TAGS_UNASSIGN_PATH, data: { tagId: tagA, entityId: personA } },
      ]) {
        const res = await apiRequestWithSelectedOrg(request, writeAttempt.method, writeAttempt.path, {
          token: superadminToken,
          selectedOrgId: staleOrgId,
          data: writeAttempt.data,
        })
        expect(res.status(), `stale org ${writeAttempt.method} ${writeAttempt.path} must return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_selection_invalid')
        expect(
          hasExpiredSelectedOrgCookie(res),
          `stale ${writeAttempt.method} ${writeAttempt.path} must NOT clear om_selected_org cookie`,
        ).toBe(false)
      }

      // 4. All-organizations (__all__) returns 400 organization_scope_required on single-org routes
      //    and scopes multi-org GET routes (pipelines, pipeline-stages) strictly to Org B for userOrgBOnly.
      for (const allOrgsSingleAttempt of [
        { method: 'POST', path: INTERACTION_CANCEL_PATH, data: { id: interactionCancelB } },
        { method: 'POST', path: INTERACTION_COMPLETE_PATH, data: { id: interactionCompleteB } },
        { method: 'GET', path: LABELS_PATH },
        { method: 'POST', path: LABELS_PATH, data: { label: 'All Org Label' } },
        { method: 'POST', path: LABELS_ASSIGN_PATH, data: { labelId: labelB, entityId: personB } },
        { method: 'POST', path: LABELS_UNASSIGN_PATH, data: { labelId: labelB, entityId: personB } },
        { method: 'POST', path: PIPELINES_PATH, data: { name: 'All Org Pipeline' } },
        { method: 'PUT', path: PIPELINES_PATH, data: { id: pipelineB, name: 'All Org Update' } },
        { method: 'DELETE', path: PIPELINES_PATH, data: { id: pipelineB } },
        { method: 'POST', path: PIPELINE_STAGES_PATH, data: { pipelineId: pipelineB, label: 'All Org Stage' } },
        { method: 'PUT', path: PIPELINE_STAGES_PATH, data: { id: stageB1, label: 'All Org Update' } },
        { method: 'DELETE', path: PIPELINE_STAGES_PATH, data: { id: stageB1 } },
        { method: 'POST', path: PIPELINE_STAGES_REORDER_PATH, data: { stages: [{ id: stageB1, order: 0 }] } },
        { method: 'GET', path: ADDRESS_FORMAT_PATH },
        { method: 'PUT', path: ADDRESS_FORMAT_PATH, data: { addressFormat: 'line_first' } },
        { method: 'GET', path: DICTIONARY_SORT_MODES_PATH },
        { method: 'PATCH', path: DICTIONARY_SORT_MODES_PATH, data: { dictionarySortModes: { statuses: 'label_asc' } } },
        { method: 'GET', path: STUCK_THRESHOLD_PATH },
        { method: 'PUT', path: STUCK_THRESHOLD_PATH, data: { stuckThresholdDays: 10 } },
        { method: 'POST', path: TAGS_ASSIGN_PATH, data: { tagId: tagB, entityId: personB } },
        { method: 'POST', path: TAGS_UNASSIGN_PATH, data: { tagId: tagB, entityId: personB } },
      ]) {
        const res = await apiRequestWithSelectedOrg(request, allOrgsSingleAttempt.method, allOrgsSingleAttempt.path, {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          data: allOrgsSingleAttempt.data,
        })
        expect(
          res.status(),
          `__all__ ${allOrgsSingleAttempt.method} ${allOrgsSingleAttempt.path} must return 400`,
        ).toBe(400)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_scope_required')
      }

      // userOrgBOnly holds a non-CRM role on home orgA, so __all__ fails closed (403) before reading orgA.
      const allOrgsPipelinesForSplitUser = await apiRequestWithSelectedOrg(request, 'GET', PIPELINES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsPipelinesForSplitUser.status()).toBe(403)

      const allOrgsStagesForSplitUser = await apiRequestWithSelectedOrg(request, 'GET', PIPELINE_STAGES_PATH, {
        token: userOrgBOnly.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsStagesForSplitUser.status()).toBe(403)

      // userOrgBNoHomeRole has home orgA with CRM access only in orgB: __all__ returns 200 scoped strictly to orgB.
      const allOrgsPipelinesForUserB = await apiRequestWithSelectedOrg(request, 'GET', PIPELINES_PATH, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsPipelinesForUserB.status()).toBe(200)
      const allOrgsPipelinesBody = await readJsonSafe<{ items?: Array<{ id?: string; organizationId?: string }> }>(
        allOrgsPipelinesForUserB,
      )
      expect(allOrgsPipelinesBody?.items?.some((item) => item.id === pipelineB)).toBe(true)
      expect(allOrgsPipelinesBody?.items?.some((item) => item.id === pipelineA)).toBe(false)

      const allOrgsStagesForUserB = await apiRequestWithSelectedOrg(request, 'GET', PIPELINE_STAGES_PATH, {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsStagesForUserB.status()).toBe(200)
      const allOrgsStagesBody = await readJsonSafe<{ items?: Array<{ id?: string; organizationId?: string }> }>(
        allOrgsStagesForUserB,
      )
      expect(allOrgsStagesBody?.items?.some((item) => item.id === stageB1)).toBe(true)
      expect(allOrgsStagesBody?.items?.some((item) => item.id === stageA1)).toBe(false)

      // 5. Empty organization scope fails closed without falling back to home orgA.
      const emptySettingsRes = await apiRequest(request, 'GET', ADDRESS_FORMAT_PATH, {
        token: userEmptyScope.token,
      })
      expect(emptySettingsRes.status(), 'empty scope GET address-format must return 403').toBe(403)

      const emptyPipelinesRes = await apiRequest(request, 'GET', PIPELINES_PATH, {
        token: userEmptyScope.token,
      })
      expect([200, 403]).toContain(emptyPipelinesRes.status())
      if (emptyPipelinesRes.status() === 200) {
        expect(await readJsonSafe<{ items?: unknown[]; total?: number }>(emptyPipelinesRes)).toEqual({
          items: [],
          total: 0,
        })
      }

      // 6. Verify Org A records and settings remain completely untouched.
      expect(await readInteractionStatus(request, superadminToken, orgA, personA, interactionCancelA)).toBe('planned')
      expect(await readInteractionStatus(request, superadminToken, orgA, personA, interactionCompleteA)).toBe('planned')

      const verifyAddressA = await apiRequestWithSelectedOrg(request, 'GET', ADDRESS_FORMAT_PATH, {
        token: superadminToken,
        selectedOrgId: orgA,
      })
      expect(verifyAddressA.status()).toBe(200)
      expect(await readJsonSafe<{ addressFormat?: string }>(verifyAddressA)).toEqual({ addressFormat: 'street_first' })

      const verifyThresholdA = await apiRequestWithSelectedOrg(request, 'GET', STUCK_THRESHOLD_PATH, {
        token: superadminToken,
        selectedOrgId: orgA,
      })
      expect(verifyThresholdA.status()).toBe(200)
      expect(await readJsonSafe<{ stuckThresholdDays?: number }>(verifyThresholdA)).toEqual({ stuckThresholdDays: 11 })

      const verifySortModesA = await apiRequestWithSelectedOrg(request, 'GET', DICTIONARY_SORT_MODES_PATH, {
        token: superadminToken,
        selectedOrgId: orgA,
      })
      expect(verifySortModesA.status()).toBe(200)
      expect(await readJsonSafe<{ dictionarySortModes?: Record<string, string> }>(verifySortModesA)).toMatchObject({
        dictionarySortModes: { statuses: 'label_desc' },
      })

      // Clean up Org B stage/pipeline via userOrgBOnly DELETE routes too to verify DELETE works in Org B.
      expect(
        (await apiRequestWithSelectedOrg(request, 'DELETE', PIPELINE_STAGES_PATH, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: { id: stageB1 },
        })).status(),
      ).toBe(200)
      expect(
        (await apiRequestWithSelectedOrg(request, 'DELETE', PIPELINE_STAGES_PATH, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: { id: stageB2 },
        })).status(),
      ).toBe(200)
      expect(
        (await apiRequestWithSelectedOrg(request, 'DELETE', PIPELINES_PATH, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: { id: pipelineB },
        })).status(),
      ).toBe(200)
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
