import { createReadStream, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCategoryLanding, buildCategoryTree, buildContext, buildProductList } from './data.mjs'
import { handleAccountRequest, hasOpenSession } from './account.mjs'
import { handleCartRequest } from './cart.mjs'
import { buildProductDetail, buildSuggestions } from './detail.mjs'
import { buildPage, buildPageList } from './pages.mjs'

const port = Number(process.env.FIXTURE_API_PORT ?? 3199)
const mediaDir = join(dirname(fileURLToPath(import.meta.url)), 'media')
const fallbackImage = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500" viewBox="0 0 400 500"><rect width="400" height="500" fill="#e5e0d8"/><circle cx="200" cy="250" r="80" fill="#8b7355"/></svg>'
const mediaAvailable = (name) => typeof name === 'string' && /^[a-z0-9-]+$/i.test(name)

const LIST_PARAMETERS = new Set(['page', 'pageSize', 'search', 'tagSlugs', 'priceMin', 'priceMax', 'productType', 'availability', 'sort', 'locale', 'path', 'storeSlug', 'categorySlug', 'categoryId'])
const SORT_VALUES = new Set(['relevance', 'price_asc', 'price_desc', 'title_asc', 'title_desc', 'newest', 'featured'])
const requestLog = []

function readBuyer(request) {
  const language = (request.headers['accept-language'] ?? 'en').split(/[,;-]/)[0].trim().toLowerCase()
  return { b2b: hasOpenSession(request), locale: language === 'pl' ? 'pl' : 'en' }
}

function parseListQuery(searchParams, allowCategory) {
  const options = {}
  for (const key of searchParams.keys()) {
    const optionMatch = /^options\[([^\][]+)\]$/.exec(key)
    if (optionMatch) {
      options[optionMatch[1]] = searchParams.get(key).split(',')
      continue
    }
    if (!LIST_PARAMETERS.has(key) || (!allowCategory && key.startsWith('category'))) return { error: key }
  }
  const pageSize = Number(searchParams.get('pageSize') ?? 24)
  const page = Number(searchParams.get('page') ?? 1)
  const sort = searchParams.get('sort')
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return { error: 'pageSize' }
  if (!Number.isInteger(page) || page < 1) return { error: 'page' }
  if (sort && !SORT_VALUES.has(sort)) return { error: 'sort' }
  const priceMin = searchParams.get('priceMin')
  const priceMax = searchParams.get('priceMax')
  return {
    filters: {
      page,
      pageSize,
      sort,
      search: searchParams.get('search'),
      tagSlugs: searchParams.get('tagSlugs')?.split(',') ?? [],
      priceMin: priceMin === null ? null : Number(priceMin),
      priceMax: priceMax === null ? null : Number(priceMax),
      options,
      availability: searchParams.get('availability') ?? 'all',
      categorySlug: searchParams.get('categorySlug'),
    },
  }
}

function sendJson(response, status, body, buyer) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': buyer?.b2b ? 'private, no-store' : 'public, max-age=30',
    Vary: 'Cookie, Authorization, X-Locale, Accept-Language',
  })
  response.end(JSON.stringify(body))
}

function readJsonBody(request) {
  return new Promise((resolve) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null)
      } catch {
        resolve(null)
      }
    })
  })
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://127.0.0.1:${port}`)
  if (url.pathname.startsWith('/media/')) {
    const file = join(mediaDir, url.pathname.slice('/media/'.length).replace(/[^a-z0-9.-]/gi, ''))
    if (!existsSync(file)) {
      response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' })
      return response.end(fallbackImage)
    }
    response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=3600' })
    return createReadStream(file).pipe(response)
  }
  if (url.pathname === '/__log') return sendJson(response, 200, requestLog)
  const buyer = readBuyer(request)
  if (url.pathname.startsWith('/api/cart/current')) {
    const body = request.method === 'GET' || request.method === 'DELETE' ? null : await readJsonBody(request)
    const [status, payload] = handleCartRequest(request, url.pathname.slice('/api/cart/current'.length), body, buyer)
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    return response.end(JSON.stringify(payload))
  }
  if (url.pathname.startsWith('/api/customer_accounts')) {
    const body = request.method === 'POST' || request.method === 'PUT' ? await readJsonBody(request) : null
    const result = handleAccountRequest(request, url.pathname.slice('/api/customer_accounts'.length), body)
    const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    if (result.setCookies) headers['Set-Cookie'] = result.setCookies
    response.writeHead(result.status, headers)
    return response.end(JSON.stringify(result.body))
  }
  const route = url.pathname.replace('/api/ecommerce/storefront', '')
  requestLog.push({ path: route, host: request.headers.host, forwardedHost: request.headers['x-forwarded-host'] ?? null, cookie: request.headers.cookie ?? null, query: url.search })
  if (requestLog.length > 500) requestLog.shift()
  if (route === '/context') return sendJson(response, 200, buildContext(buyer), buyer)
  if (route === '/stock-notifications' && request.method === 'POST') {
    const body = await readJsonBody(request)
    if (!body?.email || !body?.productId) return sendJson(response, 422, { error: 'invalid' }, buyer)
    return sendJson(response, 202, { ok: true }, buyer)
  }
  if (route === '/pages') return sendJson(response, 200, buildPageList(buyer), buyer)
  const pageMatch = /^\/pages\/([^/]+)$/.exec(route)
  if (pageMatch) {
    const page = buildPage(decodeURIComponent(pageMatch[1]), buyer)
    return page ? sendJson(response, 200, page, buyer) : sendJson(response, 404, { error: 'not_found' }, buyer)
  }
  if (route === '/categories') return sendJson(response, 200, buildCategoryTree(buyer), buyer)
  if (route === '/products') {
    const parsed = parseListQuery(url.searchParams, true)
    if (parsed.error) return sendJson(response, 400, { error: 'unknown_parameter', parameter: parsed.error }, buyer)
    return sendJson(response, 200, buildProductList(parsed.filters, buyer, mediaAvailable), buyer)
  }
  if (route === '/search/suggest') {
    const query = url.searchParams.get('q')
    if (query === null) return sendJson(response, 400, { error: 'invalid_query', fields: { q: 'required' } }, buyer)
    const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit') ?? 8)))
    return sendJson(response, 200, buildSuggestions(query, limit, buyer, mediaAvailable), buyer)
  }
  const productMatch = /^\/products\/([^/]+)$/.exec(route)
  if (productMatch) {
    const detail = buildProductDetail(decodeURIComponent(productMatch[1]), url.searchParams.get('variantId'), buyer, mediaAvailable)
    return detail ? sendJson(response, 200, detail, buyer) : sendJson(response, 404, { error: 'product_not_found' }, buyer)
  }
  const categoryMatch = /^\/categories\/([^/]+)$/.exec(route)
  if (categoryMatch) {
    const parsed = parseListQuery(url.searchParams, false)
    if (parsed.error) return sendJson(response, 400, { error: 'unknown_parameter', parameter: parsed.error }, buyer)
    const landing = buildCategoryLanding(decodeURIComponent(categoryMatch[1]), parsed.filters, buyer, mediaAvailable)
    return landing ? sendJson(response, 200, landing, buyer) : sendJson(response, 404, { error: 'not_found' }, buyer)
  }
  return sendJson(response, 404, { error: 'not_found' }, buyer)
})

server.listen(port, '127.0.0.1', () => {
  console.log(`[fixture-api] listening on http://127.0.0.1:${port}`)
})
