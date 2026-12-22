const STORE_ID = '6f1b1f58-52a8-4b57-9d0e-1a2b3c4d5e01'
const CATEGORY_COFFEE = '6f1b1f58-52a8-4b57-9d0e-1a2b3c4d5e11'
const CATEGORY_TEA = '6f1b1f58-52a8-4b57-9d0e-1a2b3c4d5e12'
const CATEGORY_EQUIPMENT = '6f1b1f58-52a8-4b57-9d0e-1a2b3c4d5e13'

const SORTS = ['featured', 'newest', 'title_asc', 'title_desc', 'price_asc', 'price_desc']
const SORTS_WITHOUT_PRICE = ['featured', 'newest', 'title_asc', 'title_desc']
const NET_FACTOR = 0.8

const OPTION_LABELS = {
  origin: { label: 'Origin', values: { ethiopia: 'Ethiopia', kenya: 'Kenya', colombia: 'Colombia', rwanda: 'Rwanda', brazil: 'Brazil', honduras: 'Honduras' } },
  roast: { label: 'Roast', values: { light: 'Light', medium: 'Medium', dark: 'Dark' } },
  process: { label: 'Process', values: { washed: 'Washed', natural: 'Natural', honey: 'Honey' } },
}

const SEEDS = [
  ['Guji Hambela', 'Ethiopia, jasmine and peach', 129, null, 'ethiopia', 'light', 'washed', 'guji'],
  ['Huila Pink Bourbon', 'Colombia, red fruit', 99, 129, 'colombia', 'light', 'washed', 'huila'],
  ['Nyeri AA', 'Kenya, blackcurrant', 139, null, 'kenya', 'light', 'washed', 'nyeri'],
  ['Espresso Classico', 'House blend, chocolate', 84, null, 'brazil', 'dark', 'natural', 'classico'],
  ['Nyamasheke', 'Rwanda, natural, plum', 129, null, 'rwanda', 'medium', 'natural', 'nyamasheke'],
  ['Sugarcane Decaf', 'Colombia, caramel', 119, null, 'colombia', 'medium', 'washed', 'decaf'],
  ['Yirgacheffe Konga', 'Ethiopia, bergamot', 135, null, 'ethiopia', 'light', 'washed', 'guji'],
  ['Santos Cerrado', 'Brazil, hazelnut', 79, null, 'brazil', 'medium', 'natural', 'classico'],
  ['Kirinyaga Peaberry', 'Kenya, grapefruit', 149, 169, 'kenya', 'light', 'washed', 'nyeri'],
  ['Marcala Reserva', 'Honduras, toffee', 109, null, 'honduras', 'medium', 'washed', 'huila'],
]

/** Polish copy of the fixture catalogue, so a Polish browser does not get a half-translated shop. */
const POLISH = {
  Coffee: 'Kawa', Tea: 'Herbata', Equipment: 'Akcesoria',
  'Single origins and blends, roasted every Tuesday in Kraków.': 'Kawy jednorodne i mieszanki, palone w każdy wtorek w Krakowie.',
  'Everything you need to brew at home.': 'Wszystko, czego potrzebujesz do parzenia w domu.',
  Origin: 'Pochodzenie', Roast: 'Palenie', Process: 'Obróbka',
  Ethiopia: 'Etiopia', Kenya: 'Kenia', Colombia: 'Kolumbia', Rwanda: 'Rwanda', Brazil: 'Brazylia', Honduras: 'Honduras',
  Light: 'Jasne', Medium: 'Średnie', Dark: 'Ciemne', Washed: 'Myta', Natural: 'Naturalna', Honey: 'Honey',
  'For espresso': 'Do espresso',
  'Ethiopia, jasmine and peach': 'Etiopia, jaśmin i brzoskwinia',
  'Colombia, red fruit': 'Kolumbia, czerwone owoce',
  'Kenya, blackcurrant': 'Kenia, czarna porzeczka',
  'House blend, chocolate': 'Mieszanka własna, czekolada',
  'Rwanda, natural, plum': 'Rwanda, naturalna, śliwka',
  'Colombia, caramel': 'Kolumbia, karmel',
  'Ethiopia, bergamot': 'Etiopia, bergamotka',
  'Brazil, hazelnut': 'Brazylia, orzech laskowy',
  'Kenya, grapefruit': 'Kenia, grejpfrut',
  'Honduras, toffee': 'Honduras, toffi',
  '100 pcs': '100 szt.',
  'Ceramic, size 02': 'Ceramiczny, rozmiar 02',
  'Paper filters V60': 'Filtry papierowe V60',
  'Hario V60 dripper': 'Dripper Hario V60',
}

export function localise(text, buyer) {
  if (!text || buyer.locale !== 'pl') return text
  return POLISH[text] ?? text
}

function slugify(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

function uuidFor(index) {
  return `6f1b1f58-52a8-4b57-9d0e-${String(index).padStart(12, '0')}`
}

function formatPln(amount) {
  return `${amount.toFixed(2).replace('.', ',')} zł`
}

function coffeeProducts() {
  const products = []
  for (let index = 0; index < 30; index += 1) {
    const [name, notes, amount, original, origin, roast, process, media] = SEEDS[index % SEEDS.length]
    const round = Math.floor(index / SEEDS.length)
    const title = round === 0 ? name : `${name} ${['Lot', 'Micro', 'Reserve'][round] ?? 'Lot'} ${round + 1}`
    let state = 'in_stock'
    if (index === 4) state = 'low_stock'
    if (index === 7) state = 'out_of_stock'
    if (index === 8) state = 'not_tracked'
    if (index === 12) state = 'preorder'
    products.push({
      id: uuidFor(100 + index),
      handle: slugify(title),
      title,
      subtitle: notes,
      media,
      amount,
      original,
      lowestPrior: original ? original - 10 : null,
      state,
      categoryId: CATEGORY_COFFEE,
      categoryName: 'Coffee',
      categorySlug: 'coffee',
      tags: index % 3 === 0 ? ['espresso'] : [],
      options: { origin, roast, process },
      rank: index,
    })
  }
  return products
}

function equipmentProducts() {
  return [
    { id: uuidFor(201), handle: 'paper-filters-v60', title: 'Paper filters V60', subtitle: '100 pcs', media: 'filters', amount: 24, original: null, lowestPrior: null, state: 'in_stock', categoryId: CATEGORY_EQUIPMENT, categoryName: 'Equipment', categorySlug: 'equipment', tags: [], options: {}, rank: 40 },
    { id: uuidFor(202), handle: 'hario-v60-dripper', title: 'Hario V60 dripper', subtitle: 'Ceramic, size 02', media: 'dripper', amount: 119, original: null, lowestPrior: null, state: 'in_stock', categoryId: CATEGORY_EQUIPMENT, categoryName: 'Equipment', categorySlug: 'equipment', tags: [], options: {}, rank: 41 },
  ]
}

export const PRODUCTS = [...coffeeProducts(), ...equipmentProducts()]

export const CATEGORIES = [
  { id: CATEGORY_COFFEE, name: 'Coffee', slug: 'coffee', description: 'Single origins and blends, roasted every Tuesday in Kraków.' },
  { id: CATEGORY_TEA, name: 'Tea', slug: 'tea', description: null },
  { id: CATEGORY_EQUIPMENT, name: 'Equipment', slug: 'equipment', description: 'Everything you need to brew at home.' },
]

export function buildContext(buyer) {
  return {
    store: {
      id: STORE_ID,
      code: 'ziarno',
      name: 'Ziarno',
      slug: 'ziarno',
      status: 'active',
      defaultLocale: 'en',
      supportedLocales: ['en', 'pl'],
      defaultCurrencyCode: 'PLN',
      settings: {
        branding: {},
        contact: { email: 'hello@ziarno.test', phone: '+48 12 000 00 00', address: 'Kraków' },
        display: { priceDisplayModeDefault: 'gross', enableSearch: true },
        seo: {},
      },
    },
    effectiveLocale: buyer.locale,
    requestedLocale: buyer.locale === 'en' ? null : buyer.locale,
    supportedLocales: ['en', 'pl'],
    currencyCode: 'PLN',
    capabilities: { stockNotifications: true },
    buyer: {
      isAuthenticated: buyer.b2b,
      taxMode: buyer.b2b ? 'net' : 'gross',
      displayName: buyer.b2b ? 'Ola Nowak' : null,
      companyName: buyer.b2b ? 'Kawiarnia Bez' : null,
      allowPurchaseOnAccount: buyer.b2b,
    },
  }
}

function priceFor(product, buyer) {
  const factor = buyer.b2b ? NET_FACTOR : 1
  const amount = Math.round(product.amount * factor * 100) / 100
  const original = !buyer.b2b && product.original ? product.original : null
  const lowest = original ? product.lowestPrior : null
  return {
    currencyCode: 'PLN',
    displayMode: buyer.b2b ? 'net' : 'gross',
    amount,
    formatted: formatPln(amount),
    isPromotion: original !== null,
    originalAmount: original,
    formattedOriginal: original ? formatPln(original) : null,
    lowestPriorAmount: lowest,
    formattedLowestPrior: lowest ? formatPln(lowest) : null,
  }
}

export function toListItem(product, buyer, mediaAvailable) {
  const price = priceFor(product, buyer)
  return {
    id: product.id,
    handle: product.handle,
    title: localise(product.title, buyer),
    subtitle: localise(product.subtitle, buyer),
    defaultMediaUrl: mediaAvailable(product.media) ? `/media/${product.media}.jpg` : null,
    productType: 'simple',
    isConfigurable: false,
    hasVariants: false,
    variantCount: 1,
    categories: [{ id: product.categoryId, name: localise(product.categoryName, buyer), slug: product.categorySlug }],
    tags: product.tags,
    price,
    priceRange: null,
    availability: { state: product.state, canFulfil: product.state !== 'out_of_stock', leadTimeDays: null, releaseAt: null },
    badges: price.isPromotion ? ['sale'] : [],
  }
}

function matches(product, filters, skipOption, buyer) {
  if (filters.categorySlug && product.categorySlug !== filters.categorySlug) return false
  if (filters.search && !`${product.title} ${product.subtitle} ${localise(product.subtitle, buyer)}`.toLowerCase().includes(filters.search.toLowerCase())) return false
  if (filters.tagSlugs.length && !filters.tagSlugs.every((tag) => product.tags.includes(tag))) return false
  const price = priceFor(product, buyer).amount
  if (filters.priceMin !== null && price < filters.priceMin) return false
  if (filters.priceMax !== null && price > filters.priceMax) return false
  for (const [code, values] of Object.entries(filters.options)) {
    if (code === skipOption) continue
    if (!values.includes(product.options[code])) return false
  }
  return true
}

function matchesAvailability(product, availability) {
  if (availability === 'in_stock') return product.state === 'in_stock' || product.state === 'low_stock'
  if (availability === 'available') return product.state !== 'out_of_stock'
  return true
}

function buildFacets(filters, buyer, pageItems, catalogue = PRODUCTS) {
  const options = Object.entries(OPTION_LABELS)
    .map(([code, definition]) => {
      const pool = catalogue.filter((product) => product.options[code] && matches(product, filters, code, buyer))
      return {
        code,
        label: localise(definition.label, buyer),
        values: Object.entries(definition.values).map(([value, label]) => ({
          code: value,
          label: localise(label, buyer),
          count: pool.filter((product) => product.options[code] === value).length,
        })),
      }
    })
    .filter((option) => option.values.some((value) => value.count > 0) || filters.options[option.code])
  const pool = catalogue.filter((product) => matches(product, filters, null, buyer))
  const tagCount = pool.filter((product) => product.tags.includes('espresso')).length
  const prices = pool.map((product) => priceFor(product, buyer).amount)
  const states = new Map()
  for (const item of pageItems) states.set(item.availability.state, (states.get(item.availability.state) ?? 0) + 1)
  return {
    categories: [],
    tags: tagCount || filters.tagSlugs.length ? [{ slug: 'espresso', label: localise('For espresso', buyer), count: tagCount }] : [],
    priceRange: prices.length ? { min: Math.min(...prices), max: Math.max(...prices), currencyCode: 'PLN' } : null,
    options,
    productTypes: [],
    availability: Array.from(states, ([state, count]) => ({ state, count })),
    availabilityScope: 'page',
    total: pool.length,
  }
}

function compare(sort, buyer) {
  const amount = (product) => priceFor(product, buyer).amount
  switch (sort) {
    case 'title_asc': return (left, right) => left.title.localeCompare(right.title)
    case 'title_desc': return (left, right) => right.title.localeCompare(left.title)
    case 'price_asc': return (left, right) => amount(left) - amount(right)
    case 'price_desc': return (left, right) => amount(right) - amount(left)
    case 'newest': return (left, right) => right.rank - left.rank
    default: return (left, right) => left.rank - right.rank
  }
}

function paginationFixtureProducts(search) {
  const large = search?.startsWith('Pagination catalogue')
  const sparse = search?.startsWith('Sparse catalogue')
  if (!large && !sparse) return null
  return Array.from({ length: large ? 1020 : 48 }, (_, index) => ({
    ...PRODUCTS[0],
    id: uuidFor(10_000 + index),
    handle: `pagination-fixture-${index + 1}`,
    title: `${search} ${String(index + 1).padStart(4, '0')}`,
    state: sparse && index < 24 ? 'out_of_stock' : 'in_stock',
    options: { origin: index % 2 === 0 ? 'ethiopia' : 'kenya', roast: 'light', process: 'washed' },
    rank: index,
  }))
}

export function buildProductList(filters, buyer, mediaAvailable) {
  const availableSorts = buyer.b2b ? SORTS_WITHOUT_PRICE : SORTS
  const sortUnavailable = filters.sort !== null && !availableSorts.includes(filters.sort)
  const appliedSort = filters.sort && !sortUnavailable ? filters.sort : 'featured'
  const catalogue = paginationFixtureProducts(filters.search) ?? PRODUCTS
  const matching = catalogue.filter((product) => matches(product, filters, null, buyer))
    .sort(compare(appliedSort, buyer))
  const start = (filters.page - 1) * filters.pageSize
  const items = matching.slice(start, start + filters.pageSize)
    .filter((product) => matchesAvailability(product, filters.availability))
    .map((product) => toListItem(product, buyer, mediaAvailable))
  return {
    items,
    total: matching.length,
    page: filters.page,
    pageSize: filters.pageSize,
    totalPages: Math.max(1, Math.ceil(matching.length / filters.pageSize)),
    facets: buildFacets(filters, buyer, items, catalogue),
    effectiveLocale: buyer.locale,
    requestedLocale: buyer.locale === 'en' ? null : buyer.locale,
    currencyCode: 'PLN',
    taxMode: buyer.b2b ? 'net' : 'gross',
    appliedFilters: filters.availability === 'all' ? {} : { availability: { value: filters.availability, scope: 'page' } },
    availableSorts,
    appliedSort,
    priceSort: { cap: 5000, fallback: 'unavailable', capExceeded: buyer.b2b },
    sortApproximate: false,
    sortUnavailable,
  }
}

export function buildCategoryTree(buyer) {
  return {
    tree: CATEGORIES.map((category) => ({
      id: category.id,
      name: localise(category.name, buyer),
      slug: category.slug,
      description: localise(category.description, buyer),
      depth: 0,
      parentId: null,
      productCount: PRODUCTS.filter((product) => product.categoryId === category.id).length,
      hasChildren: false,
      children: [],
    })),
    effectiveLocale: buyer.locale,
  }
}

export function buildCategoryLanding(slug, filters, buyer, mediaAvailable) {
  const category = CATEGORIES.find((entry) => entry.slug === slug)
  if (!category) return null
  return {
    category: {
      id: category.id,
      name: localise(category.name, buyer),
      slug: category.slug,
      description: localise(category.description, buyer),
      depth: 0,
      parentId: null,
      ancestorIds: [],
      breadcrumb: [{ id: category.id, name: localise(category.name, buyer), slug: category.slug }],
      children: [],
      productCount: PRODUCTS.filter((product) => product.categoryId === category.id).length,
      seo: { title: null, description: null, canonicalUrl: null },
    },
    products: buildProductList({ ...filters, categorySlug: slug }, buyer, mediaAvailable),
    effectiveLocale: buyer.locale,
  }
}
