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
  const hiddenUpdatedJobTitle = `Hidden updated ${marker}`
  const hiddenStatus = `hidden-status-${marker}`
  const hiddenSource = `hidden-source-${marker}`
  const allowedJobTitle = `Allowed title ${marker}`
  let personId: string | null = null
  let dealId: string | null = null
  let interactionId: string | null = null
  let commentId: string | null = null
  let hiddenPersonId: string | null = null
  let allowedPersonId: string | null = null
  let allowedDictionaryEntryId: string | null = null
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

    const interactionsOnly = await createMinimalRoleUser(request, {
      label: `crm-int-${marker.slice(0, 8)}`,
      features: [
        'customers.interactions.view',
        'customers.activities.view',
        'customers.people.view',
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

    const personDetailHidden = await apiRequest(
      request,
      'GET',
      `/api/customers/people/${encodeURIComponent(personId)}?include=interactions`,
      { token: interactionsOnly.token },
    )
    expect(personDetailHidden.status()).toBe(200)
    const personDetailPayload = await readJsonSafe<{ interactions?: ListItem[] }>(personDetailHidden)
    const hiddenHydratedInteraction = (personDetailPayload?.interactions ?? []).find((item) => item.id === interactionId)
    expect(hiddenHydratedInteraction).toMatchObject({ dealId, dealTitle: null })

    const dealsViewer = await createMinimalRoleUser(request, {
      label: `crm-deal-${marker.slice(0, 8)}`,
      features: [
        'customers.interactions.view',
        'customers.activities.view',
        'customers.people.view',
        'customers.deals.view',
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

    const peopleManager = await createMinimalRoleUser(request, {
      label: `crm-ppl-${marker.slice(0, 8)}`,
      features: ['customers.people.view', 'customers.people.manage'],
    })
    actors.push(peopleManager)

    const hiddenCreate = await apiRequest(request, 'POST', '/api/customers/people', {
      token: peopleManager.token,
      data: {
        firstName: 'Hidden',
        lastName: `Title ${marker}`,
        displayName: `Hidden Title ${marker}`,
        jobTitle: hiddenJobTitle,
        status: hiddenStatus,
        source: hiddenSource,
      },
    })
    expect(hiddenCreate.ok()).toBeTruthy()
    const hiddenCreatePayload = await readJsonSafe<{ id?: string; entityId?: string }>(hiddenCreate)
    hiddenPersonId = hiddenCreatePayload?.id ?? hiddenCreatePayload?.entityId ?? null
    expect(hiddenPersonId).toBeTruthy()

    const hiddenPerson = await apiRequest(request, 'GET', `/api/customers/people/${hiddenPersonId}`, {
      token: adminToken,
    })
    expect(hiddenPerson.status()).toBe(200)
    expect(await readJsonSafe(hiddenPerson)).toMatchObject({
      profile: { jobTitle: hiddenJobTitle },
    })

    const hiddenUpdate = await apiRequest(request, 'PUT', '/api/customers/people', {
      token: peopleManager.token,
      data: {
        id: hiddenPersonId,
        jobTitle: hiddenUpdatedJobTitle,
      },
    })
    expect(hiddenUpdate.ok()).toBeTruthy()

    const jobTitlesAfterDenied = await apiRequest(request, 'GET', '/api/customers/dictionaries/job-titles', {
      token: adminToken,
    })
    expect(jobTitlesAfterDenied.status()).toBe(200)
    const deniedJobTitles = await readJsonSafe<{ items?: DictionaryItem[] }>(jobTitlesAfterDenied)
    expect((deniedJobTitles?.items ?? []).some((item) => item.value === hiddenJobTitle || item.value === hiddenUpdatedJobTitle)).toBe(false)

    const statusesAfterDenied = await apiRequest(request, 'GET', '/api/customers/dictionaries/statuses', {
      token: adminToken,
    })
    expect(statusesAfterDenied.status()).toBe(200)
    const deniedStatuses = await readJsonSafe<{ items?: DictionaryItem[] }>(statusesAfterDenied)
    expect((deniedStatuses?.items ?? []).some((item) => item.value === hiddenStatus)).toBe(false)

    const sourcesAfterDenied = await apiRequest(request, 'GET', '/api/customers/dictionaries/sources', {
      token: adminToken,
    })
    expect(sourcesAfterDenied.status()).toBe(200)
    const deniedSources = await readJsonSafe<{ items?: DictionaryItem[] }>(sourcesAfterDenied)
    expect((deniedSources?.items ?? []).some((item) => item.value === hiddenSource)).toBe(false)

    const settingsManager = await createMinimalRoleUser(request, {
      label: `crm-set-${marker.slice(0, 8)}`,
      features: [
        'customers.people.view',
        'customers.people.manage',
        'customers.settings.manage',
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
    const allowedCreatePayload = await readJsonSafe<{ id?: string; entityId?: string }>(allowedCreate)
    allowedPersonId = allowedCreatePayload?.id ?? allowedCreatePayload?.entityId ?? null
    expect(allowedPersonId).toBeTruthy()

    const jobTitlesAfterAllowed = await apiRequest(request, 'GET', '/api/customers/dictionaries/job-titles', {
      token: adminToken,
    })
    expect(jobTitlesAfterAllowed.status()).toBe(200)
    const allowedDictionary = await readJsonSafe<{ items?: DictionaryItem[] }>(jobTitlesAfterAllowed)
    const createdDictionaryEntry = (allowedDictionary?.items ?? []).find((item) => item.value === allowedJobTitle)
    expect(createdDictionaryEntry).toBeDefined()
    allowedDictionaryEntryId = createdDictionaryEntry?.id ?? null
  } finally {
    if (allowedDictionaryEntryId) {
      await apiRequest(
        request,
        'DELETE',
        `/api/customers/dictionaries/job-titles/${encodeURIComponent(allowedDictionaryEntryId)}`,
        { token: adminToken },
      ).catch(() => {})
    }
    await deleteEntityIfExists(request, adminToken, '/api/customers/comments', commentId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/interactions', interactionId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', hiddenPersonId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', allowedPersonId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
    for (const actor of actors) await actor.cleanup()
  }
})
