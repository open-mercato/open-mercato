# Proposal scenario assertion preservation

27/27 whole-file original expect assertions preserved (26 callback/setup + 1 unchanged login helper) by AST comparison (actor/proposal identifier normalization only). 6 original screenshot attachment names retained. No timeout/retry/guard/production change.

| Old line | New line | Scenario | Assertion |
|---|---|---|---|
| 44 | 41 | unchanged login helper | expect(page).toHaveURL(/\/backend/, { timeout: 15_000 }) |
| 68 | 73 | per-case setup | expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy() |
| 72 | 77 | per-case setup | expect(tenantId).toBeTruthy() |
| 194 | 209 | allowed | expect(allowedApi.status()).toBe(200) |
| 195 | 210 | allowed | expect(allowedBody?.items).toEqual([expect.objectContaining({ id: dealAId, title: secretDealTitle })]) |
| 203 | 249 | allowed | expect(deniedApi.status()).toBe(403) |
| 204 | 250 | allowed | expect(await deniedApi.text()).not.toContain(secretDealTitle) |
| 213 | 277 | allowed | expect(crossOrgApi.status()).toBe(200) |
| 214 | 278 | allowed | expect(crossOrgBody?.items ?? []).toHaveLength(0) |
| 220 | 215 | allowed | expect(inboxDeal).toBeVisible({ timeout: 15_000 }) |
| 221 | 216 | allowed | expect(inboxDeal).toHaveAttribute('title', `${secretDealTitle} (${dealAId})`) |
| 226 | 221 | allowed | expect(detailDeal).toBeVisible({ timeout: 15_000 }) |
| 227 | 222 | allowed | expect(detailDeal).toHaveAttribute('title', `${secretDealTitle} (${dealAId})`) |
| 231 | 226 | allowed | expect(page.getByText('Szansa sprzedaży', { exact: true })).toBeVisible() |
| 232 | 227 | allowed | expect(page.getByText(secretDealTitle, { exact: true })).toBeVisible() |
| 233 | 228 | allowed | expect(page.getByRole('button', { name: 'Otwórz pełny ślad', exact: true })).toBeInViewport() |
| 234 | 229 | allowed | expect(page.getByRole('button', { name: 'Powrót do kolejki zadań', exact: true })).toBeInViewport() |
| 237 | 232 | allowed | expect(page.getByText(secretDealTitle, { exact: true })).toBeVisible() |
| 238 | 233 | allowed | expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true) |
| 239 | 234 | allowed | expect(page.getByRole('button', { name: 'Otwórz pełny ślad', exact: true })).toBeInViewport({ ratio: 1 }) |
| 240 | 235 | allowed | expect(page.getByRole('button', { name: 'Powrót do kolejki zadań', exact: true })).toBeInViewport({ ratio: 1 }) |
| 253 | 260 | denied | expect(fallbackRef).toBeVisible({ timeout: 10_000 }) |
| 254 | 261 | denied | expect(fallbackRef).toHaveAttribute('title', dealAId!) |
| 255 | 262 | denied | expect(page.getByText(secretDealTitle)).toHaveCount(0) |
| 268 | 288 | cross-org | expect(fallbackRef).toBeVisible({ timeout: 10_000 }) |
| 269 | 289 | cross-org | expect(fallbackRef).toHaveAttribute('title', dealAId!) |
| 270 | 290 | cross-org | expect(page.getByText(secretDealTitle)).toHaveCount(0) |

Each invocation owns its accumulated organization, role, user and deal IDs inside try/finally. Every cleanup operation attempted even if another fails; deletion response errors aggregate and fail rather than disappear. Isolated browser context always closes.
