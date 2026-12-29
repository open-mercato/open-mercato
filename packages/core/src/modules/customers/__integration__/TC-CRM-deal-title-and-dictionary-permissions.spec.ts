import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers', 'auth', 'directory'],
}

type ListItem = {
  id?: string
  dealId?: string | null
  dealTitle?: string | null
  jobTitle?: string | null
}

type DictionaryItem = { id?: string; value?: string }

async function readItems(response: Awaited<ReturnType<typeof apiRequest>>): Promise<ListItem[]> {
  const payload = await readJsonSafe<{ items?: ListItem[] }>(response)
  return payload?.items ?? []
}

test('interaction deal titles and person dictionary writes respect related feature grants', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const marker = randomUUID()
  const dealTitle = `Secret deal ${marker}`
  const hiddenJobTitle = `Hidden title ${marker}`
  const allowedJobTitle = `Allowed title ${marker}`
  let personId: string | null = null
  let dealId: string | null = null
  let interactionId: string | null = null
  let commentId: string | null = null
  let hiddenPersonId: string | null = null
  let allowedPersonId: string | null = null
  const actors: Array<{ cleanup: () => Promise<void> }> = []

  try {
    personId = await createPersonFixture(request, adminToken, {
      firstName: 'Deal',
      lastName: `Title ${marker}`,
      displayName: `Deal Title ${marker}`,
    })
    dealId = await createDealFixture(request, adminToken, {
      title: dealTitle,
      personIds: [personId],
      status: 'open',
    })
    const interactionResponse = await apiRequest(request, 'POST', '/api/customers/interactions', {
      token: adminToken,
      data: {
        entityId: personId,
        dealId,
        interactionType: 'note',
        title: `Linked note ${marker}`,
      },
    })
    expect(interactionResponse.ok()).toBeTruthy()
    interactionId = (await readJsonSafe<{ id?: string }>(interactionResponse))?.id ?? null
    expect(interactionId).toBeTruthy()

    const commentResponse = await apiRequest(request, 'POST', '/api/customers/comments', {
      token: adminToken,
      data: { entityId: personId, dealId, body: `Linked comment ${marker}` },
    })
    expect(commentResponse.ok()).toBeTruthy()
    commentId = (await readJsonSafe<{ id?: string }>(commentResponse))?.id ?? null

    const interactionsOnly = await createMinimalRoleUser(request, adminToken, {
      label: `crm-int-${marker.slice(0, 8)}`,
      features: [
        'customers.interactions.view',
        'customers.activities.view',
        'customers.people.view',
        'dashboards.view',
      ],
    })
    actors.push(interactionsOnly)

    const interactionList = await apiRequest(
      request,
      'GET',
      `/api/customers/interactions?entityId=${encodeURIComponent(personId)}&limit=100`,
      { token: interactionsOnly.token },
    )
    expect(interactionList.status()).toBe(200)
    const hiddenInteraction = (await readItems(interactionList)).find((item) => item.id === interactionId)
    expect(hiddenInteraction).toMatchObject({ dealId, dealTitle: null })

    const activityList = await apiRequest(
      request,
      'GET',
      `/api/customers/activities?entityId=${encodeURIComponent(personId)}&pageSize=100`,
      { token: interactionsOnly.token },
    )
    expect(activityList.status()).toBe(200)
    const hiddenActivity = (await readItems(activityList)).find((item) => item.dealId === dealId)
    expect(hiddenActivity?.dealTitle ?? null).toBeNull()

    const commentList = await apiRequest(
      request,
      'GET',
      `/api/customers/comments?entityId=${encodeURIComponent(personId)}&pageSize=100`,
      { token: interactionsOnly.token },
    )
    expect(commentList.status()).toBe(200)
    const hiddenComment = (await readItems(commentList)).find((item) => item.id === commentId)
    expect(hiddenComment?.dealTitle ?? null).toBeNull()

    const dealsViewer = await createMinimalRoleUser(request, adminToken, {
      label: `crm-deal-${marker.slice(0, 8)}`,
      features: [
        'customers.interactions.view',
        'customers.activities.view',
        'customers.people.view',
        'customers.deals.view',
        'dashboards.view',
      ],
    })
    actors.push(dealsViewer)

    const visibleInteractions = await apiRequest(
      request,
      'GET',
      `/api/customers/interactions?entityId=${encodeURIComponent(personId)}&limit=100`,
      { token: dealsViewer.token },
    )
    expect(visibleInteractions.status()).toBe(200)
    expect((await readItems(visibleInteractions)).find((item) => item.id === interactionId)).toMatchObject({
      dealId,
      dealTitle,
    })

    const peopleManager = await createMinimalRoleUser(request, adminToken, {
      label: `crm-ppl-${marker.slice(0, 8)}`,
      features: ['customers.people.view', 'customers.people.manage', 'dashboards.view'],
    })
    actors.push(peopleManager)

    const hiddenCreate = await apiRequest(request, 'POST', '/api/customers/people', {
      token: peopleManager.token,
      data: {
        firstName: 'Hidden',
        lastName: `Title ${marker}`,
        displayName: `Hidden Title ${marker}`,
        jobTitle: hiddenJobTitle,
        status: `hidden-status-${marker}`,
        source: `hidden-source-${marker}`,
      },
    })
    expect(hiddenCreate.ok()).toBeTruthy()
    hiddenPersonId = (await readJsonSafe<{ id?: string; entityId?: string }>(hiddenCreate))?.id
      ?? (await readJsonSafe<{ entityId?: string }>(hiddenCreate))?.entityId
      ?? null

    const hiddenPerson = await apiRequest(request, 'GET', `/api/customers/people/${hiddenPersonId}`, {
      token: adminToken,
    })
    expect(hiddenPerson.status()).toBe(200)
    expect(await readJsonSafe(hiddenPerson)).toMatchObject({
      profile: { jobTitle: hiddenJobTitle },
    })

    const jobTitlesAfterDenied = await apiRequest(request, 'GET', '/api/customers/dictionaries/job-titles', {
      token: adminToken,
    })
    expect(jobTitlesAfterDenied.status()).toBe(200)
    const deniedDictionary = await readJsonSafe<{ items?: DictionaryItem[] }>(jobTitlesAfterDenied)
    expect((deniedDictionary?.items ?? []).some((item) => item.value === hiddenJobTitle)).toBe(false)

    const settingsManager = await createMinimalRoleUser(request, adminToken, {
      label: `crm-set-${marker.slice(0, 8)}`,
      features: [
        'customers.people.view',
        'customers.people.manage',
        'customers.settings.manage',
        'dashboards.view',
      ],
    })
    actors.push(settingsManager)

    const allowedCreate = await apiRequest(request, 'POST', '/api/customers/people', {
      token: settingsManager.token,
      data: {
        firstName: 'Allowed',
        lastName: `Title ${marker}`,
        displayName: `Allowed Title ${marker}`,
        jobTitle: allowedJobTitle,
      },
    })
    expect(allowedCreate.ok()).toBeTruthy()
    allowedPersonId = (await readJsonSafe<{ id?: string; entityId?: string }>(allowedCreate))?.id
      ?? (await readJsonSafe<{ entityId?: string }>(allowedCreate))?.entityId
      ?? null

    const jobTitlesAfterAllowed = await apiRequest(request, 'GET', '/api/customers/dictionaries/job-titles', {
      token: adminToken,
    })
    expect(jobTitlesAfterAllowed.status()).toBe(200)
    const allowedDictionary = await readJsonSafe<{ items?: DictionaryItem[] }>(jobTitlesAfterAllowed)
    expect((allowedDictionary?.items ?? []).some((item) => item.value === allowedJobTitle)).toBe(true)
  } finally {
    await deleteEntityIfExists(request, adminToken, '/api/customers/comments', commentId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/interactions', interactionId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', hiddenPersonId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', allowedPersonId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
    for (const actor of actors) await actor.cleanup()
  }
})
