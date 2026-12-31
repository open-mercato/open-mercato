import { test, expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-006: record-page embeds (spec 6 — `.ai/specs/2026-12-02-reports-record-page-embeds.md`).
 *
 *  1. `GET /embeds/hosts` lists the hosts declared by modules; every host has the single
 *     `bottom` placement (reports review feedback round 2, D-8).
 *  2. An embed created on the company host (placement defaults to `bottom`) comes back from
 *     the batched `GET /embeds/render` for that placement, with its report definition.
 *  3. Validation: a retired placement (`tab`, `sidebar`, `after-header`) and a condition field
 *     the host does not expose are rejected with 400.
 *  4. A disabled embed is dropped from the render payload.
 *  5. An embed run whose record-field binding is empty is refused instead of widening the query.
 */
type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; permission?: string }
type Host = { spotId: string; hostEntityId: string; placements: Record<string, string> }
type RenderItem = { id: string; placement: string; size: string; report: { name: string } | null }

const COMPANY_SPOT = 'detail:customers.company:after-header'

test.describe('TC-REPORTS-006: record-page embeds', () => {
  test('hosts, render batching, placement and validation', async ({ request }) => {
    const token = await getAuthToken(request)

    const hostsResponse = await apiRequest(request, 'GET', '/api/reports/embeds/hosts', { token })
    expect(hostsResponse.ok()).toBe(true)
    const hosts = ((await hostsResponse.json()) as { items: Host[] }).items
    const companyHost = hosts.find((host) => host.spotId === COMPANY_SPOT)
    expect(companyHost, 'customers declares the company host').toBeTruthy()
    expect(companyHost!.placements).toEqual({ bottom: 'detail:customers.company:footer' })
    const productHost = hosts.find((host) => host.hostEntityId === 'catalog.product')
    expect(productHost?.placements).toEqual({ bottom: 'crud-form:catalog.product' })
    const orderHost = hosts.find((host) => host.hostEntityId === 'sales.order')
    expect(orderHost?.placements).toEqual({ bottom: 'sales.document.detail.order:details' })

    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    const folderItems = ((await folders.json()) as { items: FolderItem[] }).items
    const myRoot = folderItems.find((f) => f.kind === 'private' && f.ownedByViewer) ?? folderItems.find((f) => f.permission === 'edit')
    expect(myRoot, 'expected an editable folder').toBeTruthy()

    let reportId: string | null = null
    const embedIds: string[] = []
    try {
      const created = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: {
          folderId: myRoot!.id,
          name: `TC006 ${Date.now().toString(36)}`,
          type: 'grouped',
          datasetId: 'customers.entities',
          parameters: [{ key: 'companyId', kind: 'string' }],
          definition: {
            type: 'grouped',
            fields: [],
            groupBy: ['kind'],
            measures: [{ field: 'id', aggregation: 'count', alias: 'entities' }],
            filters: [],
            sort: [],
          },
        },
      })
      expect(created.status(), 'report create should return 201').toBe(201)
      reportId = ((await created.json()) as { id: string }).id

      const binding = { companyId: { source: 'record-field', recordField: 'company.id' } }
      const createEmbed = async (data: Record<string, unknown>) => apiRequest(request, 'POST', '/api/reports/embeds', {
        token,
        data: { hostSpotId: COMPANY_SPOT, artifactType: 'report', artifactId: reportId, paramBindings: binding, ...data },
      })

      const tabEmbed = await createEmbed({ size: 'compact', displayTitle: 'TC006 bottom' })
      expect(tabEmbed.status(), 'embed create should return 201').toBe(201)
      const tabEmbedId = ((await tabEmbed.json()) as { id: string }).id
      embedIds.push(tabEmbedId)

      const disabled = await createEmbed({ placement: 'bottom', enabled: false })
      expect(disabled.status()).toBe(201)
      const disabledId = ((await disabled.json()) as { id: string }).id
      embedIds.push(disabledId)

      const render = async (placement: string) => {
        const response = await apiRequest(request, 'GET', `/api/reports/embeds/render?spot=${encodeURIComponent(COMPANY_SPOT)}&placement=${placement}&recordId=tc006`, { token })
        expect(response.ok()).toBe(true)
        return (await response.json()) as { host: Host | null; canManage: boolean; embeds: RenderItem[] }
      }
      const tab = await render('bottom')
      expect(tab.host?.spotId).toBe(COMPANY_SPOT)
      const rendered = tab.embeds.find((item) => item.id === tabEmbedId)
      expect(rendered, 'the embed is in the batched render payload').toBeTruthy()
      expect(rendered!.placement).toBe('bottom')
      expect(rendered!.size).toBe('compact')
      expect(rendered!.report?.name).toContain('TC006')
      expect(tab.embeds.some((item) => item.id === disabledId)).toBe(false)
      const retiredPlacementRender = await apiRequest(request, 'GET', `/api/reports/embeds/render?spot=${encodeURIComponent(COMPANY_SPOT)}&placement=tab&recordId=tc006`, { token })
      expect(retiredPlacementRender.status()).toBe(400)

      for (const placement of ['tab', 'sidebar', 'after-header']) {
        const wrongPlacement = await apiRequest(request, 'POST', '/api/reports/embeds', {
          token,
          data: { hostSpotId: productHost!.spotId, artifactType: 'report', artifactId: reportId, placement },
        })
        expect(wrongPlacement.status(), `placement ${placement} is retired`).toBe(400)
      }

      const wrongCondition = await createEmbed({
        visibility: { condition: { kind: 'rule', field: 'company.notAField', op: 'eq', value: 'x' } },
      })
      expect(wrongCondition.status()).toBe(400)

      const emptyBinding = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, {
        token,
        data: { mode: 'sync', tier: 'interactive', embedId: tabEmbedId, params: {} },
      })
      expect(emptyBinding.ok(), 'an embed run with an empty bound parameter must not run').toBe(false)
    } finally {
      for (const embedId of embedIds) await deleteEntityByBody(request, token, '/api/reports/embeds', embedId)
      await deleteEntityByBody(request, token, '/api/reports/reports', reportId)
    }
  })
})
