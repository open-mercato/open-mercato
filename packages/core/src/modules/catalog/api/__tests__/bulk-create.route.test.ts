/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

const mockContainer = {
  resolve: jest.fn(),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('../../lib/bulkCreateMutationGuards', () => ({
  runBulkCreateMutationGuards: jest.fn(async () => ({ ok: true })),
}))

const mockQueue = { enqueue: jest.fn(async () => undefined) }

jest.mock('../../lib/catalogQueue', () => ({
  getCatalogQueue: jest.fn(() => mockQueue),
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { QueuePublicationTimeoutError } from '@open-mercato/queue/publication'
import { runBulkCreateMutationGuards } from '../../lib/bulkCreateMutationGuards'
import { CATALOG_BULK_ENQUEUE_TIMEOUT_MS } from '../../lib/enqueueBulkJob'
import { POST as postProductsBulkCreate } from '../products/bulk-create/route'
import { POST as postCategoriesBulkCreate } from '../categories/bulk-create/route'

function request(path: string, body: unknown) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('catalog bulk-create routes — organization scoping', () => {
  const createJob = jest.fn(async (_input: unknown, scope: { organizationId: string | null }) => ({
    id: '11111111-1111-4111-8111-111111111111',
    ...scope,
  }))

  beforeEach(() => {
    jest.clearAllMocks()
    createJob.mockClear()
    mockQueue.enqueue.mockClear()
    mockContainer.resolve.mockImplementation((token: string) =>
      token === 'progressService' ? { createJob } : null,
    )
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      // The caller's home organization — must NOT be used once a different
      // organization is selected via the header (issue #6427).
      orgId: 'org-home',
    })
  })

  it('products/bulk-create creates the job and enqueues under the selected organization, not the caller\'s home org', async () => {
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-b',
      filterIds: ['org-b'],
      allowedIds: null,
      tenantId: 'tenant-1',
    })

    const response = await postProductsBulkCreate(
      request('/api/catalog/products/bulk-create', { items: [{ title: 'Widget' }] }),
    )

    expect(response.status).toBe(202)
    expect(runBulkCreateMutationGuards as jest.Mock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-b' }),
    )
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-b' }),
    )
    expect(mockQueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ scope: expect.objectContaining({ organizationId: 'org-b' }) }),
      { timeoutMs: CATALOG_BULK_ENQUEUE_TIMEOUT_MS, jobType: 'catalog:product-bulk-create' },
    )
  })

  it('categories/bulk-create creates the job and enqueues under the selected organization, not the caller\'s home org', async () => {
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-b',
      filterIds: ['org-b'],
      allowedIds: null,
      tenantId: 'tenant-1',
    })

    const response = await postCategoriesBulkCreate(
      request('/api/catalog/categories/bulk-create', { items: [{ name: 'Widgets' }] }),
    )

    expect(response.status).toBe(202)
    expect(runBulkCreateMutationGuards as jest.Mock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-b' }),
    )
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-b' }),
    )
    expect(mockQueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ scope: expect.objectContaining({ organizationId: 'org-b' }) }),
      { timeoutMs: CATALOG_BULK_ENQUEUE_TIMEOUT_MS },
    )
  })

  it('returns the guard rejection and queues nothing when a mutation guard blocks the batch', async () => {
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-b',
      filterIds: ['org-b'],
      allowedIds: null,
      tenantId: 'tenant-1',
    })
    ;(runBulkCreateMutationGuards as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 423,
      body: { error: 'Locked' },
    })

    const response = await postCategoriesBulkCreate(
      request('/api/catalog/categories/bulk-create', { items: [{ name: 'Widgets' }] }),
    )

    expect(response.status).toBe(423)
    await expect(response.json()).resolves.toEqual({ error: 'Locked' })
    expect(createJob).not.toHaveBeenCalled()
    expect(mockQueue.enqueue).not.toHaveBeenCalled()
  })

  it('uses the account organization the scope resolves to when no organization is selected', async () => {
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-home',
      filterIds: ['org-home'],
      allowedIds: null,
      tenantId: 'tenant-1',
    })

    const response = await postProductsBulkCreate(
      request('/api/catalog/products/bulk-create', { items: [{ title: 'Widget' }] }),
    )

    expect(response.status).toBe(202)
    expect(createJob).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-home' }),
    )
  })

  const routes = [
    {
      name: 'products/bulk-create',
      post: () => postProductsBulkCreate(
        request('/api/catalog/products/bulk-create', { items: [{ title: 'Widget' }] }),
      ),
    },
    {
      name: 'categories/bulk-create',
      post: () => postCategoriesBulkCreate(
        request('/api/catalog/categories/bulk-create', { items: [{ name: 'Widgets' }] }),
      ),
    },
  ]

  describe.each(routes)('$name — organization selection the single create refuses (issue #7076)', ({ post }) => {
    it('answers 422 and queues nothing when the selected organization is rejected', async () => {
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: 'org-home',
        filterIds: ['org-home'],
        allowedIds: null,
        tenantId: 'tenant-1',
        selectionRejected: true,
      })

      const response = await post()

      expect(response.status).toBe(422)
      await expect(response.json()).resolves.toEqual(
        expect.objectContaining({ ok: false, progressJobId: null, message: expect.stringContaining('no longer available') }),
      )
      expect(runBulkCreateMutationGuards as jest.Mock).not.toHaveBeenCalled()
      expect(createJob).not.toHaveBeenCalled()
      expect(mockQueue.enqueue).not.toHaveBeenCalled()
    })

    it('answers 400 and queues nothing under "All organizations" instead of writing into the home organization', async () => {
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: 'tenant-1',
      })

      const response = await post()

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual(
        expect.objectContaining({ ok: false, progressJobId: null, message: 'Organization context is required' }),
      )
      expect(createJob).not.toHaveBeenCalled()
      expect(mockQueue.enqueue).not.toHaveBeenCalled()
    })

    it('answers 400, not 401, for a superadmin without a home organization under "All organizations"', async () => {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'superadmin-1',
        tenantId: 'tenant-1',
        orgId: null,
        isSuperAdmin: true,
      })
      ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: 'tenant-1',
      })

      const response = await post()

      expect(response.status).toBe(400)
      expect(createJob).not.toHaveBeenCalled()
      expect(mockQueue.enqueue).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['products', postProductsBulkCreate, { items: [{ title: 'Widget' }] }],
    ['categories', postCategoriesBulkCreate, { items: [{ name: 'Tools' }] }],
  ])('%s/bulk-create fails the progress job and answers 500 when the job cannot be queued', async (resource, post, body) => {
    const failJob = jest.fn(async () => undefined)
    mockContainer.resolve.mockImplementation((token: string) =>
      token === 'progressService' ? { createJob, failJob } : null,
    )
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({ selectedId: 'org-home' })
    mockQueue.enqueue.mockRejectedValueOnce(new Error('[internal] broker detail'))

    const response = await post(request(`/api/catalog/${resource}/bulk-create`, body))

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({
      ok: false,
      progressJobId: '11111111-1111-4111-8111-111111111111',
      message: 'The bulk operation could not be queued',
    })
    expect(failJob).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      {
        errorMessage: 'The bulk operation could not be queued',
        nonRestartable: true,
        onlyFromPending: true,
        meta: { enqueueOutcome: 'failed' },
      },
      { tenantId: 'tenant-1', organizationId: 'org-home', userId: 'user-1' },
    )
  })

  it.each([
    ['products', postProductsBulkCreate, { items: [{ title: 'Widget' }] }],
    ['categories', postCategoriesBulkCreate, { items: [{ name: 'Tools' }] }],
  ])('%s/bulk-create records an uncertain non-restartable failure and answers 500 on enqueue timeout', async (resource, post, body) => {
    const failJob = jest.fn(async () => undefined)
    mockContainer.resolve.mockImplementation((token: string) =>
      token === 'progressService' ? { createJob, failJob } : null,
    )
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({ selectedId: 'org-home' })
    mockQueue.enqueue.mockRejectedValueOnce(new QueuePublicationTimeoutError(CATALOG_BULK_ENQUEUE_TIMEOUT_MS))

    const response = await post(request(`/api/catalog/${resource}/bulk-create`, body))

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({
      ok: false,
      progressJobId: '11111111-1111-4111-8111-111111111111',
      message: 'Could not confirm the bulk operation was queued in time. It will not run — please try again.',
    })
    expect(failJob).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      {
        errorMessage: 'Could not confirm the bulk operation was queued in time. It will not run — please try again.',
        nonRestartable: true,
        onlyFromPending: true,
        meta: { enqueueOutcome: 'uncertain' },
      },
      { tenantId: 'tenant-1', organizationId: 'org-home', userId: 'user-1' },
    )
  })

  it.each([
    [
      'products',
      postProductsBulkCreate,
      {
        items: [
          { title: 'Prefixed', cf_style_code: 'A-1' },
          { title: 'Object form', customFields: { style_code: 'B-2', care_notes: 'Hand wash' } },
          { title: 'Plain' },
        ],
      },
    ],
    [
      'categories',
      postCategoriesBulkCreate,
      {
        items: [
          { name: 'Prefixed', cf_season: 'winter' },
          { name: 'Object form', customFields: { season: 'summer' } },
          { name: 'Plain' },
        ],
      },
    ],
  ])('%s/bulk-create keeps each row\'s custom-field values in the queued payload', async (resource, post, body) => {
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({ selectedId: 'org-home' })

    const response = await post(request(`/api/catalog/${resource}/bulk-create`, body))

    expect(response.status).toBe(202)
    const [payload] = mockQueue.enqueue.mock.calls[0] as unknown as [{ items: Array<Record<string, unknown>> }]
    const customFieldsByRow = payload.items.map((item) => item.customFields)
    expect(customFieldsByRow).toEqual(
      resource === 'products'
        ? [{ style_code: 'A-1' }, { style_code: 'B-2', care_notes: 'Hand wash' }, undefined]
        : [{ season: 'winter' }, { season: 'summer' }, undefined],
    )
    for (const item of payload.items) {
      expect(Object.keys(item).some((key) => key.startsWith('cf_'))).toBe(false)
    }
  })

  it.each(['optionSchema', 'option_schema'] as const)(
    'products/bulk-create rejects oversized legacy metadata.%s rows with 400 and localized issue paths before queueing',
    async (legacyKey) => {
      const response = await postProductsBulkCreate(
        request('/api/catalog/products/bulk-create', {
          items: [
            {
              title: 'Legacy ReDoS Product',
              metadata: {
                [legacyKey]: [{ title: `a${'-'.repeat(32_000)}a`, values: [] }],
              },
            },
          ],
        }),
      )

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({
        ok: false,
        progressJobId: null,
        message: 'Invalid payload',
        errors: [
          {
            path: `items.0.metadata.${legacyKey}.0.title`,
            message: 'Option title must be at most 255 characters.',
          },
        ],
      })
      expect(createJob).not.toHaveBeenCalled()
      expect(mockQueue.enqueue).not.toHaveBeenCalled()
    },
  )
})
