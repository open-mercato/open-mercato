import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
  generateUniqueCurrencyCode,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const currencies = '/api/currencies/currencies'
const rates = '/api/currencies/exchange-rates'

test('TC-CUR-016: a rename and a rate reactivation cannot both commit for the old code', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const from = await createRandomCurrencyFixture(request, token, { name: 'QA rename source' })
  let toId: string | null = null
  let rateId: string | null = null
  try {
    const to = await createRandomCurrencyFixture(request, token, { name: 'QA rename target' })
    toId = to.id
    const created = await apiRequest(request, 'POST', rates, {
      token,
      data: {
        ...getTokenContext(token),
        fromCurrencyCode: from.code,
        toCurrencyCode: to.code,
        rate: '1.25000000',
        date: new Date().toISOString(),
        source: `qa-${randomUUID()}`,
        isActive: true,
      },
    })
    expect(created.status()).toBe(201)
    rateId = expectId((await readJsonSafe<{ id: string }>(created))?.id, 'Expected rate id')
    const code = generateUniqueCurrencyCode()
    const rename = () => apiRequest(request, 'PUT', currencies, { token, data: { id: from.id, code } })
    const activate = (isActive: boolean) => apiRequest(request, 'PUT', rates, {
      token, data: { id: rateId, isActive },
    })

    expect((await rename()).status()).toBe(400)
    expect((await activate(false)).status()).toBe(200)
    const [renamed, reactivated] = await Promise.all([rename(), activate(true)])
    expect([renamed.status(), reactivated.status()].sort()).toEqual([200, 400])

    const currency = await apiRequest(request, 'GET', `${currencies}?id=${from.id}`, { token })
    const rate = await apiRequest(request, 'GET', `${rates}?id=${rateId}`, { token })
    expect(currency.status()).toBe(200)
    expect(rate.status()).toBe(200)
    expect((await readJsonSafe<{ items: { code: string }[] }>(currency))?.items).toMatchObject([
      { code: renamed.ok() ? code : from.code },
    ])
    expect((await readJsonSafe<{ items: { isActive: boolean }[] }>(rate))?.items).toMatchObject([
      { isActive: reactivated.ok() },
    ])

    if (reactivated.ok()) {
      expect((await activate(false)).status()).toBe(200)
      expect((await rename()).status()).toBe(200)
    }
    expect((await activate(true)).status()).toBe(400)
  } finally {
    await deleteCurrenciesEntityIfExists(request, token, rates, rateId)
    await deleteCurrenciesEntityIfExists(request, token, currencies, toId)
    await deleteCurrenciesEntityIfExists(request, token, currencies, from.id)
  }
})
