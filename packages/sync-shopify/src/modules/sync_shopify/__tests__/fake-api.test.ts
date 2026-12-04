import { createFakeShopifyFetch, FAKE_SHOPIFY_CLIENT_ID, FAKE_SHOPIFY_CLIENT_SECRET, FAKE_SHOPIFY_SHOP_DOMAIN } from '../lib/fake-api'

it('matches a Shopify OAuth request by hostname and pathname', async () => {
  const fallback = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
    .mockResolvedValue(new Response(null, { status: 502 }))
  const fakeFetch = createFakeShopifyFetch(fallback)
  const response = await fakeFetch(`https://${FAKE_SHOPIFY_SHOP_DOMAIN.toUpperCase()}/admin/oauth/access_token?trace=qa`, {
    method: 'POST',
    body: new URLSearchParams({ client_id: FAKE_SHOPIFY_CLIENT_ID, client_secret: FAKE_SHOPIFY_CLIENT_SECRET }),
  })

  expect(response.status).toBe(200)
  await expect(response.json()).resolves.toHaveProperty('access_token')
  expect(fallback).not.toHaveBeenCalled()
})

it('passes requests for other hosts to the supplied fetch', async () => {
  const response = new Response(null, { status: 204 })
  const fallback = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>().mockResolvedValue(response)
  const fakeFetch = createFakeShopifyFetch(fallback)
  const request = new Request('https://fixtures.example.test/admin/api/2026-07/graphql.json')
  const init = { method: 'GET' }

  await expect(fakeFetch(request, init)).resolves.toBe(response)
  expect(fallback).toHaveBeenCalledWith(request, init)
})
