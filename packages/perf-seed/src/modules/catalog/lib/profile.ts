import { PERF_TIERS, type PerfTier } from '@open-mercato/shared/lib/perfSeed'
import type { CatalogPriceDisplayMode, CatalogProductOptionSchema } from '@open-mercato/core/modules/catalog/data/types'

export { PERF_TIERS, type PerfTier }

export const PERF_PROFILE_IDS = ['perf-v2'] as const
export type PerfProfileId = (typeof PERF_PROFILE_IDS)[number]
export const RETIRED_PERF_PROFILE_IDS = ['perf-v1'] as const

export type ProductBucket = 'light' | 'medium' | 'heavy' | 'extreme'

export type ProductBucketSpec = {
  bucket: ProductBucket
  weight: number
  minVariants: number
  maxVariants: number
  minPricesPerVariant: number
  maxPricesPerVariant: number
}

export type PriceKindSpec = {
  code: string
  title: string
  currencyCode: 'USD' | 'EUR' | 'PLN'
  displayMode: CatalogPriceDisplayMode
  isPromotion: boolean
  kind: 'regular' | 'tier' | 'promotion'
  taxRate: string
  minQuantity: number
  priceMultiplier: number
}

export type CategoryLeafSpec = {
  name: string
  slug: string
}

export type CategoryMidSpec = {
  name: string
  slug: string
  children: CategoryLeafSpec[]
}

export type CategoryRootSpec = {
  name: string
  slug: string
  children: CategoryMidSpec[]
}

export type OptionSchemaSpec = {
  code: string
  name: string
  description: string
  schema: CatalogProductOptionSchema
}

export type PerfProfile = {
  id: PerfProfileId
  tierProducts: Record<PerfTier, number>
  serviceRatio: number
  productBuckets: ProductBucketSpec[]
  variantSkew: number
  productHistoryDays: number
  recentWindowDays: number
  offerRate: number
  twoOfferRate: number
  channelCount: number
  unitConversionRate: number
  twoUnitConversionRate: number
  categoryAssignmentWeights: number[]
  categoryZipfExponent: number
  tagCount: number
  tagAssignmentWeights: number[]
  tagZipfExponent: number
  priceHistoryWindowDays: number
  priceHistoryCountWeights: number[]
  uniqueTokenRate: number
  hotProductCount: number
  catalogCap: number
  variantByProductCap: number
  priceKinds: PriceKindSpec[]
  optionSchemas: OptionSchemaSpec[]
  categoryTree: CategoryRootSpec[]
}

const OPTION_COLORS = ['Black', 'White', 'Slate', 'Cobalt', 'Forest', 'Amber', 'Crimson', 'Sand', 'Silver'] as const
const OPTION_SIZES = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL'] as const
const OPTION_SHOE_SIZES = ['36', '37', '38', '39', '40', '41', '42', '43', '44', '45', '46'] as const
const OPTION_WIDTHS = ['Narrow', 'Standard', 'Wide', 'ExtraWide', 'Athletic', 'Relaxed'] as const
const OPTION_STORAGES = ['64GB', '128GB', '256GB', '512GB', '1TB', '2TB', '4TB', '8TB'] as const
const OPTION_FINISHES = ['Matte', 'Brushed', 'Anodized', 'Satin', 'Gloss', 'Textured', 'Raw', 'Ceramic'] as const
const OPTION_MATERIALS = ['Oak', 'Walnut', 'Birch', 'Steel', 'Aluminum', 'Bamboo', 'Ash', 'Composite'] as const
const OPTION_LENGTHS = ['60cm', '80cm', '100cm', '120cm', '140cm', '160cm', '180cm', '200cm'] as const
const OPTION_PACKS = ['Single', 'Pack2', 'Pack4', 'Pack6', 'Pack12', 'Case24', 'Tray36', 'Pallet48'] as const
const OPTION_VOLUMES = ['100ml', '250ml', '500ml', '750ml', '1L', '2L', '5L', '10L'] as const
const OPTION_VOLTAGES = ['12V', '24V', '48V', '110V', '220V', '230V', '380V', '400V'] as const
const OPTION_GRADES = ['Standard', 'Commercial', 'Industrial', 'Marine', 'Precision', 'HeavyDuty', 'Compact', 'Pro'] as const
const OPTION_FLAVORS = ['Natural', 'Citrus', 'Berry', 'Mint', 'Vanilla', 'Cocoa', 'Spiced', 'Herbal'] as const
const OPTION_FORMATS = ['A6', 'A5', 'A4', 'A3', 'Letter', 'Legal', 'Square', 'Panoramic'] as const
const OPTION_BINDINGS = ['Spiral', 'Hardcover', 'Softcover', 'Stitched', 'Ringed', 'Folio', 'Loose', 'Archival'] as const

function buildOptionSchemaSpec(
  code: string,
  name: string,
  description: string,
  first: { code: string; label: string; values: readonly string[] },
  second: { code: string; label: string; values: readonly string[] },
): OptionSchemaSpec {
  return {
    code,
    name,
    description,
    schema: {
      version: 1,
      name,
      description,
      options: [
        {
          code: first.code,
          label: first.label,
          inputType: 'select',
          isRequired: true,
          choices: first.values.map((value) => ({ code: value.toLowerCase(), label: value })),
        },
        {
          code: second.code,
          label: second.label,
          inputType: 'select',
          isRequired: true,
          choices: second.values.map((value) => ({ code: value.toLowerCase(), label: value })),
        },
      ],
    },
  }
}

export const PERF_OPTION_SCHEMAS: OptionSchemaSpec[] = [
  buildOptionSchemaSpec(
    'perf-schema-01',
    'Apparel Size and Color',
    'Standard apparel sizing and colorway matrix.',
    { code: 'size', label: 'Size', values: OPTION_SIZES },
    { code: 'color', label: 'Color', values: OPTION_COLORS },
  ),
  buildOptionSchemaSpec(
    'perf-schema-02',
    'Footwear Size and Width',
    'EU footwear sizes paired with fit widths.',
    { code: 'eu_size', label: 'EU Size', values: OPTION_SHOE_SIZES },
    { code: 'width', label: 'Width', values: OPTION_WIDTHS },
  ),
  buildOptionSchemaSpec(
    'perf-schema-03',
    'Electronics Capacity and Finish',
    'Storage capacities paired with chassis finish.',
    { code: 'storage', label: 'Storage', values: OPTION_STORAGES },
    { code: 'finish', label: 'Finish', values: OPTION_FINISHES },
  ),
  buildOptionSchemaSpec(
    'perf-schema-04',
    'Furniture Length and Material',
    'Modular lengths paired with surface materials.',
    { code: 'length', label: 'Length', values: OPTION_LENGTHS },
    { code: 'material', label: 'Material', values: OPTION_MATERIALS },
  ),
  buildOptionSchemaSpec(
    'perf-schema-05',
    'Packaging Volume and Pack',
    'Container volumes paired with case packs.',
    { code: 'volume', label: 'Volume', values: OPTION_VOLUMES },
    { code: 'pack', label: 'Pack', values: OPTION_PACKS },
  ),
  buildOptionSchemaSpec(
    'perf-schema-06',
    'Hardware Voltage and Grade',
    'Electrical voltage ratings paired with duty grade.',
    { code: 'voltage', label: 'Voltage', values: OPTION_VOLTAGES },
    { code: 'grade', label: 'Grade', values: OPTION_GRADES },
  ),
  buildOptionSchemaSpec(
    'perf-schema-07',
    'Cosmetics Shade and Volume',
    'Palette shades paired with container sizes.',
    { code: 'shade', label: 'Shade', values: OPTION_COLORS },
    { code: 'volume', label: 'Volume', values: OPTION_VOLUMES },
  ),
  buildOptionSchemaSpec(
    'perf-schema-08',
    'Industrial Length and Grade',
    'Cut lengths paired with mechanical grade.',
    { code: 'length', label: 'Length', values: OPTION_LENGTHS },
    { code: 'grade', label: 'Grade', values: OPTION_GRADES },
  ),
  buildOptionSchemaSpec(
    'perf-schema-09',
    'Consumables Flavor and Pack',
    'Flavor profiles paired with distribution packs.',
    { code: 'flavor', label: 'Flavor', values: OPTION_FLAVORS },
    { code: 'pack', label: 'Pack', values: OPTION_PACKS },
  ),
  buildOptionSchemaSpec(
    'perf-schema-10',
    'Stationery Format and Binding',
    'Sheet formats paired with binding methods.',
    { code: 'format', label: 'Format', values: OPTION_FORMATS },
    { code: 'binding', label: 'Binding', values: OPTION_BINDINGS },
  ),
]

export const PERF_PRICE_KINDS: PriceKindSpec[] = [
  {
    code: 'perf-retail-usd',
    title: 'Perf Retail USD',
    currencyCode: 'USD',
    displayMode: 'excluding-tax',
    isPromotion: false,
    kind: 'regular',
    taxRate: '0.0000',
    minQuantity: 1,
    priceMultiplier: 1,
  },
  {
    code: 'perf-retail-eur',
    title: 'Perf Retail EUR',
    currencyCode: 'EUR',
    displayMode: 'including-tax',
    isPromotion: false,
    kind: 'regular',
    taxRate: '19.0000',
    minQuantity: 1,
    priceMultiplier: 0.92,
  },
  {
    code: 'perf-retail-pln',
    title: 'Perf Retail PLN',
    currencyCode: 'PLN',
    displayMode: 'including-tax',
    isPromotion: false,
    kind: 'regular',
    taxRate: '23.0000',
    minQuantity: 1,
    priceMultiplier: 4.05,
  },
  {
    code: 'perf-wholesale-usd',
    title: 'Perf Wholesale USD',
    currencyCode: 'USD',
    displayMode: 'excluding-tax',
    isPromotion: false,
    kind: 'tier',
    taxRate: '0.0000',
    minQuantity: 10,
    priceMultiplier: 0.82,
  },
  {
    code: 'perf-promo-eur',
    title: 'Perf Promo EUR',
    currencyCode: 'EUR',
    displayMode: 'including-tax',
    isPromotion: true,
    kind: 'promotion',
    taxRate: '19.0000',
    minQuantity: 1,
    priceMultiplier: 0.78,
  },
  {
    code: 'perf-promo-pln',
    title: 'Perf Promo PLN',
    currencyCode: 'PLN',
    displayMode: 'including-tax',
    isPromotion: true,
    kind: 'promotion',
    taxRate: '23.0000',
    minQuantity: 1,
    priceMultiplier: 3.45,
  },
]

const CATEGORY_SPEC_SEED: Array<{
  name: string
  slug: string
  mids: Array<{ name: string; slug: string; leaves: Array<{ name: string; slug: string }> }>
}> = [
  {
    name: 'Electronics',
    slug: 'perf-cat-electronics',
    mids: [
      {
        name: 'Computing',
        slug: 'perf-cat-electronics-computing',
        leaves: [
          { name: 'Workstations', slug: 'perf-cat-electronics-computing-workstations' },
          { name: 'Ultrabooks', slug: 'perf-cat-electronics-computing-ultrabooks' },
          { name: 'Mini Servers', slug: 'perf-cat-electronics-computing-mini-servers' },
        ],
      },
      {
        name: 'Audio Systems',
        slug: 'perf-cat-electronics-audio',
        leaves: [
          { name: 'Studio Monitors', slug: 'perf-cat-electronics-audio-monitors' },
          { name: 'Headphones', slug: 'perf-cat-electronics-audio-headphones' },
          { name: 'Microphones', slug: 'perf-cat-electronics-audio-microphones' },
        ],
      },
      {
        name: 'Networking',
        slug: 'perf-cat-electronics-networking',
        leaves: [
          { name: 'Managed Switches', slug: 'perf-cat-electronics-networking-switches' },
          { name: 'Access Points', slug: 'perf-cat-electronics-networking-access-points' },
          { name: 'Fiber Gateways', slug: 'perf-cat-electronics-networking-gateways' },
        ],
      },
      {
        name: 'Peripherals',
        slug: 'perf-cat-electronics-peripherals',
        leaves: [
          { name: 'Keyboards', slug: 'perf-cat-electronics-peripherals-keyboards' },
          { name: 'Docking Hubs', slug: 'perf-cat-electronics-peripherals-docks' },
          { name: 'Displays', slug: 'perf-cat-electronics-peripherals-displays' },
        ],
      },
    ],
  },
  {
    name: 'Apparel',
    slug: 'perf-cat-apparel',
    mids: [
      {
        name: 'Outerwear',
        slug: 'perf-cat-apparel-outerwear',
        leaves: [
          { name: 'Shell Jackets', slug: 'perf-cat-apparel-outerwear-shells' },
          { name: 'Insulated Parkas', slug: 'perf-cat-apparel-outerwear-parkas' },
          { name: 'Softshell Vests', slug: 'perf-cat-apparel-outerwear-vests' },
        ],
      },
      {
        name: 'Footwear',
        slug: 'perf-cat-apparel-footwear',
        leaves: [
          { name: 'Trail Runners', slug: 'perf-cat-apparel-footwear-trail' },
          { name: 'Safety Boots', slug: 'perf-cat-apparel-footwear-safety' },
          { name: 'Everyday Sneakers', slug: 'perf-cat-apparel-footwear-sneakers' },
        ],
      },
      {
        name: 'Workwear',
        slug: 'perf-cat-apparel-workwear',
        leaves: [
          { name: 'Utility Trousers', slug: 'perf-cat-apparel-workwear-trousers' },
          { name: 'Coveralls', slug: 'perf-cat-apparel-workwear-coveralls' },
          { name: 'Shop Aprons', slug: 'perf-cat-apparel-workwear-aprons' },
        ],
      },
      {
        name: 'Base Layers',
        slug: 'perf-cat-apparel-baselayers',
        leaves: [
          { name: 'Merino Tops', slug: 'perf-cat-apparel-baselayers-tops' },
          { name: 'Thermal Leggings', slug: 'perf-cat-apparel-baselayers-leggings' },
          { name: 'Compression Socks', slug: 'perf-cat-apparel-baselayers-socks' },
        ],
      },
    ],
  },
  {
    name: 'Home and Workspace',
    slug: 'perf-cat-workspace',
    mids: [
      {
        name: 'Desks and Tables',
        slug: 'perf-cat-workspace-desks',
        leaves: [
          { name: 'Standing Desks', slug: 'perf-cat-workspace-desks-standing' },
          { name: 'Conference Tables', slug: 'perf-cat-workspace-desks-conference' },
          { name: 'Drafting Benches', slug: 'perf-cat-workspace-desks-drafting' },
        ],
      },
      {
        name: 'Seating',
        slug: 'perf-cat-workspace-seating',
        leaves: [
          { name: 'Task Chairs', slug: 'perf-cat-workspace-seating-task' },
          { name: 'Drafting Stools', slug: 'perf-cat-workspace-seating-stools' },
          { name: 'Lounge Armchairs', slug: 'perf-cat-workspace-seating-lounge' },
        ],
      },
      {
        name: 'Lighting',
        slug: 'perf-cat-workspace-lighting',
        leaves: [
          { name: 'Desk Lamps', slug: 'perf-cat-workspace-lighting-desk' },
          { name: 'Linear Pendants', slug: 'perf-cat-workspace-lighting-pendants' },
          { name: 'Floor Uplights', slug: 'perf-cat-workspace-lighting-floor' },
        ],
      },
      {
        name: 'Storage Units',
        slug: 'perf-cat-workspace-storage',
        leaves: [
          { name: 'Modular Shelving', slug: 'perf-cat-workspace-storage-shelving' },
          { name: 'Mobile Pedestals', slug: 'perf-cat-workspace-storage-pedestals' },
          { name: 'Locking Cabinets', slug: 'perf-cat-workspace-storage-cabinets' },
        ],
      },
    ],
  },
  {
    name: 'Industrial Supplies',
    slug: 'perf-cat-industrial',
    mids: [
      {
        name: 'Fasteners',
        slug: 'perf-cat-industrial-fasteners',
        leaves: [
          { name: 'Hex Bolts', slug: 'perf-cat-industrial-fasteners-bolts' },
          { name: 'Rivet Kits', slug: 'perf-cat-industrial-fasteners-rivets' },
          { name: 'Anchor Studs', slug: 'perf-cat-industrial-fasteners-anchors' },
        ],
      },
      {
        name: 'Power Tools',
        slug: 'perf-cat-industrial-tools',
        leaves: [
          { name: 'Rotary Drivers', slug: 'perf-cat-industrial-tools-drivers' },
          { name: 'Angle Grinders', slug: 'perf-cat-industrial-tools-grinders' },
          { name: 'Laser Levels', slug: 'perf-cat-industrial-tools-lasers' },
        ],
      },
      {
        name: 'Electrical',
        slug: 'perf-cat-industrial-electrical',
        leaves: [
          { name: 'Circuit Breakers', slug: 'perf-cat-industrial-electrical-breakers' },
          { name: 'Power Supplies', slug: 'perf-cat-industrial-electrical-psu' },
          { name: 'Sensor Modules', slug: 'perf-cat-industrial-electrical-sensors' },
        ],
      },
      {
        name: 'Safety Gear',
        slug: 'perf-cat-industrial-safety',
        leaves: [
          { name: 'Hard Hats', slug: 'perf-cat-industrial-safety-helmets' },
          { name: 'Protective Eyewear', slug: 'perf-cat-industrial-safety-eyewear' },
          { name: 'Cut Resistant Gloves', slug: 'perf-cat-industrial-safety-gloves' },
        ],
      },
    ],
  },
  {
    name: 'Outdoor Equipment',
    slug: 'perf-cat-outdoor',
    mids: [
      {
        name: 'Camping',
        slug: 'perf-cat-outdoor-camping',
        leaves: [
          { name: 'Expedition Tents', slug: 'perf-cat-outdoor-camping-tents' },
          { name: 'Sleeping Bags', slug: 'perf-cat-outdoor-camping-bags' },
          { name: 'Camp Stoves', slug: 'perf-cat-outdoor-camping-stoves' },
        ],
      },
      {
        name: 'Packs and Bags',
        slug: 'perf-cat-outdoor-packs',
        leaves: [
          { name: 'Daypacks', slug: 'perf-cat-outdoor-packs-daypacks' },
          { name: 'Dry Duffels', slug: 'perf-cat-outdoor-packs-duffels' },
          { name: 'Hydration Vests', slug: 'perf-cat-outdoor-packs-hydration' },
        ],
      },
      {
        name: 'Cycling',
        slug: 'perf-cat-outdoor-cycling',
        leaves: [
          { name: 'Gravel Frames', slug: 'perf-cat-outdoor-cycling-frames' },
          { name: 'Wheelsets', slug: 'perf-cat-outdoor-cycling-wheelsets' },
          { name: 'Bike Lights', slug: 'perf-cat-outdoor-cycling-lights' },
        ],
      },
      {
        name: 'Navigation',
        slug: 'perf-cat-outdoor-navigation',
        leaves: [
          { name: 'GPS Trackers', slug: 'perf-cat-outdoor-navigation-gps' },
          { name: 'Field Compasses', slug: 'perf-cat-outdoor-navigation-compasses' },
          { name: 'Solar Chargers', slug: 'perf-cat-outdoor-navigation-solar' },
        ],
      },
    ],
  },
  {
    name: 'Health and Care',
    slug: 'perf-cat-health',
    mids: [
      {
        name: 'Diagnostics',
        slug: 'perf-cat-health-diagnostics',
        leaves: [
          { name: 'Thermometers', slug: 'perf-cat-health-diagnostics-thermometers' },
          { name: 'Pulse Oximeters', slug: 'perf-cat-health-diagnostics-oximeters' },
          { name: 'Test Kits', slug: 'perf-cat-health-diagnostics-kits' },
        ],
      },
      {
        name: 'Personal Care',
        slug: 'perf-cat-health-personal',
        leaves: [
          { name: 'Skin Balms', slug: 'perf-cat-health-personal-balms' },
          { name: 'Cleansing Gels', slug: 'perf-cat-health-personal-gels' },
          { name: 'Mineral Lotions', slug: 'perf-cat-health-personal-lotions' },
        ],
      },
      {
        name: 'Recovery',
        slug: 'perf-cat-health-recovery',
        leaves: [
          { name: 'Foam Rollers', slug: 'perf-cat-health-recovery-rollers' },
          { name: 'Resistance Bands', slug: 'perf-cat-health-recovery-bands' },
          { name: 'Thermal Packs', slug: 'perf-cat-health-recovery-packs' },
        ],
      },
      {
        name: 'Hygiene',
        slug: 'perf-cat-health-hygiene',
        leaves: [
          { name: 'Dispensers', slug: 'perf-cat-health-hygiene-dispensers' },
          { name: 'Sanitizing Wipes', slug: 'perf-cat-health-hygiene-wipes' },
          { name: 'Air Filters', slug: 'perf-cat-health-hygiene-filters' },
        ],
      },
    ],
  },
  {
    name: 'Food and Pantry',
    slug: 'perf-cat-pantry',
    mids: [
      {
        name: 'Beverages',
        slug: 'perf-cat-pantry-beverages',
        leaves: [
          { name: 'Roast Coffee', slug: 'perf-cat-pantry-beverages-coffee' },
          { name: 'Loose Leaf Tea', slug: 'perf-cat-pantry-beverages-tea' },
          { name: 'Botanical Tonics', slug: 'perf-cat-pantry-beverages-tonics' },
        ],
      },
      {
        name: 'Dry Goods',
        slug: 'perf-cat-pantry-dry',
        leaves: [
          { name: 'Artisan Grains', slug: 'perf-cat-pantry-dry-grains' },
          { name: 'Pasta Cuts', slug: 'perf-cat-pantry-dry-pasta' },
          { name: 'Baking Flours', slug: 'perf-cat-pantry-dry-flours' },
        ],
      },
      {
        name: 'Snacks',
        slug: 'perf-cat-pantry-snacks',
        leaves: [
          { name: 'Nut Mixes', slug: 'perf-cat-pantry-snacks-nuts' },
          { name: 'Energy Bars', slug: 'perf-cat-pantry-snacks-bars' },
          { name: 'Crisp Crackers', slug: 'perf-cat-pantry-snacks-crackers' },
        ],
      },
      {
        name: 'Condiments',
        slug: 'perf-cat-pantry-condiments',
        leaves: [
          { name: 'Cold Pressed Oils', slug: 'perf-cat-pantry-condiments-oils' },
          { name: 'Spice Blends', slug: 'perf-cat-pantry-condiments-spices' },
          { name: 'Fermented Sauces', slug: 'perf-cat-pantry-condiments-sauces' },
        ],
      },
    ],
  },
  {
    name: 'Packaging and Office',
    slug: 'perf-cat-office',
    mids: [
      {
        name: 'Shipping Materials',
        slug: 'perf-cat-office-shipping',
        leaves: [
          { name: 'Corrugated Boxes', slug: 'perf-cat-office-shipping-boxes' },
          { name: 'Kraft Mailers', slug: 'perf-cat-office-shipping-mailers' },
          { name: 'Packing Tapes', slug: 'perf-cat-office-shipping-tapes' },
        ],
      },
      {
        name: 'Labeling',
        slug: 'perf-cat-office-labeling',
        leaves: [
          { name: 'Thermal Labels', slug: 'perf-cat-office-labeling-thermal' },
          { name: 'Barcode Ribbons', slug: 'perf-cat-office-labeling-ribbons' },
          { name: 'Asset Tags', slug: 'perf-cat-office-labeling-tags' },
        ],
      },
      {
        name: 'Paper Goods',
        slug: 'perf-cat-office-paper',
        leaves: [
          { name: 'Notebooks', slug: 'perf-cat-office-paper-notebooks' },
          { name: 'Copy Reams', slug: 'perf-cat-office-paper-reams' },
          { name: 'Presentation Folders', slug: 'perf-cat-office-paper-folders' },
        ],
      },
      {
        name: 'Desk Organization',
        slug: 'perf-cat-office-organization',
        leaves: [
          { name: 'Cable Trays', slug: 'perf-cat-office-organization-trays' },
          { name: 'Document Binders', slug: 'perf-cat-office-organization-binders' },
          { name: 'Dry Erase Boards', slug: 'perf-cat-office-organization-boards' },
        ],
      },
    ],
  },
]

export const PERF_CATEGORY_TREE: CategoryRootSpec[] = CATEGORY_SPEC_SEED.map((root) => ({
  name: root.name,
  slug: root.slug,
  children: root.mids.map((mid) => ({
    name: mid.name,
    slug: mid.slug,
    children: mid.leaves,
  })),
}))

export const PERF_V2: PerfProfile = {
  id: 'perf-v2',
  tierProducts: {
    XS: 500,
    S: 10_000,
    M: 50_000,
    L: 250_000,
  },
  serviceRatio: 0.05,
  productBuckets: [
    { bucket: 'light', weight: 0.55, minVariants: 1, maxVariants: 1, minPricesPerVariant: 1, maxPricesPerVariant: 2 },
    { bucket: 'medium', weight: 0.30, minVariants: 2, maxVariants: 5, minPricesPerVariant: 2, maxPricesPerVariant: 3 },
    { bucket: 'heavy', weight: 0.13, minVariants: 6, maxVariants: 15, minPricesPerVariant: 3, maxPricesPerVariant: 4 },
    { bucket: 'extreme', weight: 0.02, minVariants: 25, maxVariants: 60, minPricesPerVariant: 3, maxPricesPerVariant: 5 },
  ],
  variantSkew: 1.8,
  productHistoryDays: 730,
  recentWindowDays: 14,
  offerRate: 0.30,
  twoOfferRate: 0.35,
  channelCount: 3,
  unitConversionRate: 0.30,
  twoUnitConversionRate: 0.35,
  categoryAssignmentWeights: [0, 0.60, 0.30, 0.10],
  categoryZipfExponent: 1.1,
  tagCount: 50,
  tagAssignmentWeights: [0.20, 0.40, 0.25, 0.15],
  tagZipfExponent: 1.1,
  priceHistoryWindowDays: 45,
  priceHistoryCountWeights: [0, 0.50, 0.35, 0.15],
  uniqueTokenRate: 0.02,
  hotProductCount: 50,
  catalogCap: 20_000,
  variantByProductCap: 2_000,
  priceKinds: PERF_PRICE_KINDS,
  optionSchemas: PERF_OPTION_SCHEMAS,
  categoryTree: PERF_CATEGORY_TREE,
}

export const PERF_PROFILES: Record<PerfProfileId, PerfProfile> = {
  'perf-v2': PERF_V2,
}

export const PRODUCT_BRANDS = [
  'Nordvek', 'Soltera', 'Kestrel', 'Veltrix', 'Bramwell', 'Oakhaven', 'Targen', 'Lumina',
  'Ferrovia', 'Mirell', 'Caldera', 'Alderbrook', 'Stratos', 'Halcyon', 'Veridian', 'Korsan',
  'Borealis', 'Monolith', 'Aurelia', 'Riven', 'Quarry', 'Pelagos', 'Trident', 'Valen',
] as const

export const PRODUCT_ADJECTIVES = [
  'Modular', 'Compact', 'Precision', 'Ergonomic', 'Reinforced', 'Lightweight', 'Thermal',
  'AllWeather', 'Acoustic', 'Artisan', 'HeavyDuty', 'Portable', 'Balanced', 'Insulated',
  'Weatherproof', 'Adjustable', 'LowProfile', 'HighFlow', 'MultiZone', 'Seamless',
] as const

export const PRODUCT_NOUNS = [
  'Controller', 'Workstation', 'Enclosure', 'Backpack', 'Monitor', 'Converter', 'Terminal',
  'Organizer', 'Dispenser', 'Lantern', 'Compressor', 'Regulator', 'Bracket', 'Cartridge',
  'Manifold', 'Platform', 'Container', 'Analyzer', 'Coupler', 'Assembly', 'Scanner',
  'Station', 'Harness', 'Module',
] as const

export const PRODUCT_SERIES = [
  'Core', 'Apex', 'Pulse', 'Atlas', 'Nova', 'Edge', 'Prime', 'Craft', 'Field', 'Studio',
] as const

export const DESCRIPTION_CLAUSES = [
  'engineered for consistent daily operation across commercial environments',
  'built with serviceable assemblies and durable anodized enclosures',
  'calibrated for predictable performance under sustained workload cycles',
  'designed for rapid deployment and straightforward field maintenance',
  'tested for dimensional accuracy and long-term material stability',
  'compatible with standard mounting rails and modular storage racks',
  'packaged for direct fulfillment and multi-warehouse inventory tracking',
  'verified against strict tolerance specifications for fleet rollouts',
] as const

export const SERVICE_VERBS = [
  'Preventive Maintenance', 'On-Site Calibration', 'Hardware Commissioning', 'System Integration',
  'Warranty Inspection', 'Fleet Deployment', 'Operator Training', 'Compliance Audit',
  'Preventive Diagnostics', 'Annual Servicing',
] as const

export const SERVICE_SCOPES = ['onsite', 'remote', 'workshop', 'hybrid'] as const

export const TAG_GROUPS = ['Collection', 'Season', 'Channel', 'Tier', 'Program'] as const
export const TAG_NAMES = [
  'Alpha', 'Bravo', 'Cedar', 'Delta', 'Echo', 'Falcon', 'Garnet', 'Harbor', 'Iris', 'Juniper',
] as const

export const UNIT_FAMILIES = [
  {
    baseUnit: 'pc',
    conversions: [
      { unitCode: 'pkg', toBaseFactor: '6.000000000000' },
      { unitCode: 'box', toBaseFactor: '12.000000000000' },
      { unitCode: 'set', toBaseFactor: '4.000000000000' },
    ],
  },
  {
    baseUnit: 'g',
    conversions: [
      { unitCode: 'kg', toBaseFactor: '1000.000000000000' },
      { unitCode: 'lb', toBaseFactor: '453.592370000000' },
    ],
  },
  {
    baseUnit: 'ml',
    conversions: [
      { unitCode: 'l', toBaseFactor: '1000.000000000000' },
      { unitCode: 'cl', toBaseFactor: '10.000000000000' },
    ],
  },
  {
    baseUnit: 'cm',
    conversions: [
      { unitCode: 'm', toBaseFactor: '100.000000000000' },
      { unitCode: 'in', toBaseFactor: '2.540000000000' },
    ],
  },
] as const

export const UNIQUE_TOKEN_PREFIX = 'Catuni'
export const UNIQUE_TOKEN_SYLLABLES = [
  'ba', 'be', 'bo', 'da', 'de', 'do', 'ka', 'ke', 'ko', 'la', 'le', 'lo', 'ma', 'me', 'mo', 'ra', 're', 'ro', 'ta', 'te',
] as const
export const UNIQUE_TOKEN_WIDTH = 5

export const NO_MATCH_TERMS = [
  'zzznomatchperf0001',
  'zzznomatchperf0002',
  'zzznomatchperf0003',
  'zzznomatchperf0004',
  'zzznomatchperf0005',
  'zzznomatchperf0006',
  'zzznomatchperf0007',
  'zzznomatchperf0008',
  'zzznomatchperf0009',
  'zzznomatchperf0010',
] as const
