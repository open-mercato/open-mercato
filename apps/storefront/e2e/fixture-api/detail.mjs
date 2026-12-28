import { PRODUCTS, localise, toListItem } from './data.mjs'

const GALLERY = ['guji', 'huila', 'nyeri', 'classico', 'nyamasheke', 'decaf']
const SIZES = [['250', '250 g', 1], ['1000', '1 kg', 3.4]]
const GRINDS = [['whole', 'Whole bean'], ['filter', 'Filter'], ['espresso', 'Espresso']]
const POLISH_GRINDS = { whole: 'Ziarna', filter: 'Filtr', espresso: 'Espresso' }
const POLISH_ROASTS = { light: 'jasne', medium: 'średnie', dark: 'ciemne' }
const POLISH_PROCESSES = { washed: 'myta', natural: 'naturalna', honey: 'honey' }

function describe(product, buyer) {
  const roast = product.options?.roast
  const process = product.options?.process
  if (buyer.locale === 'pl') {
    return `<p>${localise(product.subtitle, buyer)}. Palona w małych partiach w każdy wtorek.</p><ul><li>Stopień palenia: ${POLISH_ROASTS[roast] ?? 'brak danych'}</li><li>Obróbka: ${POLISH_PROCESSES[process] ?? 'brak danych'}</li></ul>`
  }
  return `<p>${product.subtitle}. Roasted in small batches every Tuesday.</p><ul><li>Roast level: ${roast ?? 'n/a'}</li><li>Process: ${process ?? 'n/a'}</li></ul>`
}

function formatPln(amount) {
  return `${amount.toFixed(2).replace('.', ',')} zł`
}

function scalePrice(price, factor) {
  const scale = (value) => (value === null ? null : Math.round(value * factor * 100) / 100)
  const amount = scale(price.amount)
  const original = scale(price.originalAmount)
  const lowest = scale(price.lowestPriorAmount)
  return {
    ...price,
    amount,
    formatted: formatPln(amount),
    originalAmount: original,
    formattedOriginal: original === null ? null : formatPln(original),
    lowestPriorAmount: lowest,
    formattedLowestPrior: lowest === null ? null : formatPln(lowest),
  }
}

function tiersFor(price, buyer) {
  if (!buyer.b2b) return []
  return [[1, 5, 1], [6, 11, 0.94], [12, null, 0.88]].map(([minQuantity, maxQuantity, factor]) => {
    const amount = Math.round(price.amount * factor * 100) / 100
    return { minQuantity, maxQuantity, amount, formatted: formatPln(amount) }
  })
}

const REVIEWS = [
  ['Marta', 5, '2026-11-18', 'Sweet and clean, exactly as described. Arrived three days after roasting.', 'Słodka i czysta, dokładnie jak w opisie. Przyszła trzy dni po paleniu.'],
  ['Tomek', 5, '2026-11-02', 'My go-to for the morning filter.', 'Moja stała kawa do porannego przelewu.'],
  ['Ania', 4, '2026-10-21', 'Very good, though I would grind a touch finer than suggested.', 'Bardzo dobra, choć mielę odrobinę drobniej, niż podano.'],
]
const ATTRIBUTE_LABELS = { origin: ['Origin', 'Pochodzenie'], roast: ['Roast', 'Palenie'], process: ['Process', 'Obróbka'] }
const ATTRIBUTE_VALUES = { ethiopia: 'Ethiopia', kenya: 'Kenya', colombia: 'Colombia', rwanda: 'Rwanda', brazil: 'Brazil', honduras: 'Honduras', light: 'Light', medium: 'Medium', dark: 'Dark', washed: 'Washed', natural: 'Natural', honey: 'Honey' }

/** Data the real storefront API does not serve yet; the fixture has it so every part of the product page can be exercised. */
function extrasFor(product, buyer) {
  const polish = buyer.locale === 'pl'
  if (product.categorySlug !== 'coffee') {
    return {
      brand: { name: product.handle.startsWith('hario') ? 'Hario' : 'Ziarno' },
      safety: {
        manufacturer: { name: 'Hario Co., Ltd.', address: '9-3 Nihonbashi Tomizawa-cho, Chuo-ku, Tokyo, Japan', contact: 'support@hario.test' },
        responsiblePerson: { name: 'Ziarno Sp. z o.o.', address: 'ul. Zabłocie 20, 30-701 Kraków', contact: 'hello@ziarno.test' },
        warnings: polish ? 'Nie wlewać wrzątku do zimnego naczynia.' : 'Do not pour boiling water into a cold vessel.',
      },
    }
  }
  const rated = product.rank % 3 !== 2
  return {
    brand: { name: 'Ziarno Roasters' },
    rating: rated ? { average: 4.7, count: REVIEWS.length } : null,
    reviews: rated ? REVIEWS.map(([author, rating, createdAt, english, translated], index) => ({ id: `${product.id}-review-${index}`, author, rating, createdAt, body: polish ? translated : english })) : [],
    highlights: product.tags?.includes('espresso') ? [polish ? 'Do espresso' : 'For espresso'] : [],
    attributes: Object.entries(product.options ?? {}).flatMap(([code, value]) => (ATTRIBUTE_LABELS[code] ? [{ code, label: ATTRIBUTE_LABELS[code][polish ? 1 : 0], value: localise(ATTRIBUTE_VALUES[value] ?? value, buyer) }] : [])),
  }
}

export function findProduct(idOrHandle) {
  return PRODUCTS.find((product) => product.id === idOrHandle || product.handle === idOrHandle) ?? null
}

export function variantsFor(product, buyer, mediaAvailable) {
  if (product.categorySlug !== 'coffee') return []
  const base = toListItem(product, buyer, mediaAvailable)
  const variants = []
  SIZES.forEach(([sizeCode, sizeLabel, factor], sizeIndex) => {
    GRINDS.forEach(([grindCode, grindLabel], grindIndex) => {
      if (sizeCode === '1000' && grindCode === 'filter') return
      const price = scalePrice(base.price, factor)
      const soldOut = product.state === 'out_of_stock' || (sizeCode === '250' && grindCode === 'espresso')
      variants.push({
        id: `${product.id.slice(0, 24)}${String(sizeIndex * 10 + grindIndex + 1).padStart(4, '0')}${product.id.slice(28)}`,
        name: `${sizeLabel}, ${buyer.locale === 'pl' ? POLISH_GRINDS[grindCode] : grindLabel}`,
        sku: `${product.handle.toUpperCase().slice(0, 8)}-${sizeCode}-${grindCode.toUpperCase().slice(0, 3)}`,
        optionValues: { size: sizeCode, grind: grindCode },
        isDefault: sizeIndex === 0 && grindIndex === 0,
        price,
        priceTiers: tiersFor(price, buyer),
        availability: soldOut
          ? { state: 'out_of_stock', canFulfil: false, leadTimeDays: null, releaseAt: null }
          : { ...base.availability },
        dimensions: null,
        weightValue: sizeCode === '250' ? 250 : 1000,
        weightUnit: 'g',
      })
    })
  })
  return variants
}

export function buildProductDetail(idOrHandle, variantId, buyer, mediaAvailable) {
  const product = findProduct(idOrHandle)
  if (!product) return null
  const { categories: _categories, ...item } = toListItem(product, buyer, mediaAvailable)
  const variants = variantsFor(product, buyer, mediaAvailable)
  const selected = variants.find((variant) => variant.id === variantId) ?? variants.find((variant) => variant.isDefault) ?? null
  const names = [product.media, ...GALLERY.filter((name) => name !== product.media)].slice(0, 4).filter((name) => mediaAvailable(name))
  const related = PRODUCTS.filter((other) => other.categoryId === product.categoryId && other.id !== product.id).slice(0, 4)
  return {
    ...item,
    hasVariants: variants.length > 0,
    isConfigurable: variants.length > 0,
    variantCount: Math.max(variants.length, 1),
    description: describe(product, buyer),
    sku: product.handle.toUpperCase().slice(0, 12),
    media: names.map((name, index) => ({ id: `${product.id}-media-${index}`, url: `/media/${name}.jpg`, alt: null, sortOrder: index })),
    dimensions: null,
    weightValue: null,
    weightUnit: null,
    categories: [{ id: product.categoryId, name: localise(product.categoryName, buyer), slug: product.categorySlug, ancestorIds: [] }],
    breadcrumb: [{ id: product.categoryId, name: localise(product.categoryName, buyer), slug: product.categorySlug }],
    optionSchema: variants.length
      ? {
          options: [
            { code: 'size', label: buyer.locale === 'pl' ? 'Rozmiar' : 'Size', inputType: 'select', isRequired: true, choices: SIZES.map(([code, label]) => ({ code, label })) },
            { code: 'grind', label: buyer.locale === 'pl' ? 'Mielenie' : 'Grind', inputType: 'select', isRequired: true, choices: GRINDS.map(([code, label]) => ({ code, label: buyer.locale === 'pl' ? POLISH_GRINDS[code] : label })) },
          ],
        }
      : null,
    variants,
    selectedVariantId: selected?.id ?? null,
    ...extrasFor(product, buyer),
    priceTiers: selected ? selected.priceTiers : tiersFor(item.price, buyer),
    quantityRules: buyer.b2b ? { minOrderQuantity: 6, maxOrderQuantity: 240, quantityIncrement: 6 } : { minOrderQuantity: null, maxOrderQuantity: null, quantityIncrement: null },
    relatedProducts: related.map((other) => toListItem(other, buyer, mediaAvailable)),
    seo: { title: null, description: null, canonicalUrl: null },
  }
}

export function buildSuggestions(query, limit, buyer, mediaAvailable) {
  const needle = query.trim().toLowerCase()
  if (needle.length < 2) return { products: [], categories: [], suggestions: [], effectiveLocale: buyer.locale }
  const products = PRODUCTS.filter((product) => product.title.toLowerCase().includes(needle)).slice(0, limit)
  const categories = [...new Map(PRODUCTS.map((product) => [product.categoryId, product])).values()]
    .filter((product) => `${product.categoryName} ${localise(product.categoryName, buyer)}`.toLowerCase().includes(needle))
    .slice(0, limit)
  return {
    products: products.map((product) => {
      const item = toListItem(product, buyer, mediaAvailable)
      return { id: item.id, handle: item.handle, title: item.title, defaultMediaUrl: item.defaultMediaUrl, formattedPrice: item.price?.formatted ?? null }
    }),
    categories: categories.map((product) => ({ id: product.categoryId, name: localise(product.categoryName, buyer), slug: product.categorySlug })),
    suggestions: [],
    effectiveLocale: buyer.locale,
  }
}
