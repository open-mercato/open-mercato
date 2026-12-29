const UPDATED_AT = '2026-11-12T09:00:00.000Z'

const PAGES = [
  {
    slug: 'privacy',
    title: ['Privacy policy', 'Polityka prywatności'],
    html: [
      '<h1>Who looks after your data</h1><p>Ziarno Sp. z o.o., ul. Zabłocie 20, 30-701 Kraków, is the controller of the data you leave in this shop. Write to <a href="mailto:hello@ziarno.test">hello@ziarno.test</a> about anything on this page.</p><h2>What we keep</h2><ul><li>Your address and order history, to deliver what you bought.</li><li>Your e-mail address, when you ask to hear that a product is back.</li></ul><h2>How long</h2><p>An address left for a back-in-stock note is removed once the note is sent, or after 90 days.</p>',
      '<h1>Kto odpowiada za Twoje dane</h1><p>Administratorem danych zostawionych w sklepie jest Ziarno Sp. z o.o., ul. Zabłocie 20, 30-701 Kraków. W sprawach opisanych na tej stronie napisz na <a href="mailto:hello@ziarno.test">hello@ziarno.test</a>.</p><h2>Co przechowujemy</h2><ul><li>Adres i historię zamówień, żeby dostarczyć zakupy.</li><li>Adres e-mail, gdy prosisz o wiadomość o powrocie produktu.</li></ul><h2>Jak długo</h2><p>Adres zostawiony do powiadomienia o dostępności usuwamy po wysłaniu wiadomości albo po 90 dniach.</p>',
    ],
  },
  {
    slug: 'terms',
    title: ['Terms of sale', 'Regulamin'],
    html: [
      '<p>Orders are roasted on Tuesday and leave the roastery by Thursday.</p><h2>Returns</h2><p>You can return unopened coffee within 14 days.</p>',
      '<p>Zamówienia palimy we wtorek i wysyłamy do czwartku.</p><h2>Zwroty</h2><p>Nieotwartą kawę możesz zwrócić w ciągu 14 dni.</p>',
    ],
  },
  { slug: 'lookbook', title: ['Lookbook', 'Lookbook'], blocks: [{ type: 'hero', props: { title: 'Autumn roast' } }] },
]

function toRef(page, buyer) {
  return { slug: page.slug, locale: buyer.locale, title: page.title[buyer.locale === 'pl' ? 1 : 0], updatedAt: UPDATED_AT }
}

/** Static pages the real storefront API does not serve yet. The block page is left out of the list, so only its own address shows it. */
export function buildPageList(buyer) {
  return { items: PAGES.filter((page) => page.html).map((page) => toRef(page, buyer)), nextCursor: null, effectiveLocale: buyer.locale }
}

export function buildPage(slug, buyer) {
  const page = PAGES.find((entry) => entry.slug === slug)
  if (!page) return null
  return {
    ...toRef(page, buyer),
    body: page.html ? { format: 'html', value: page.html[buyer.locale === 'pl' ? 1 : 0] } : { format: 'blocks', value: page.blocks },
    seo: { title: null, description: null, canonical: null, noindex: false },
    publishedAt: UPDATED_AT,
    versionRef: '3',
    requestedLocale: buyer.locale,
    effectiveLocale: buyer.locale,
  }
}
