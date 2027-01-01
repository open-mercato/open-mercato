export type OrbPalette = {
  id: string
  name: string
  colors: [string, string, string]
}

const TIER_PALETTES: Record<'fast' | 'balanced' | 'flagship' | 'reasoning', OrbPalette> = {
  fast: {
    id: 'tier-fast',
    name: 'Fast',
    colors: ['#8f86ff', '#d9ccff', '#c8f04a'],
  },
  balanced: {
    id: 'tier-balanced',
    name: 'Balanced',
    colors: ['#3f7bf2', '#a9e0ff', '#ffd3ee'],
  },
  flagship: {
    id: 'tier-flagship',
    name: 'Flagship',
    colors: ['#7a2fd0', '#ff9fc4', '#ffcf8a'],
  },
  reasoning: {
    id: 'tier-reasoning',
    name: 'Reasoning',
    colors: ['#2563eb', '#67e8f9', '#e0e7ff'],
  },
}

const CURATED_POOL: readonly OrbPalette[] = [
  { id: 'pool-indigo-lime', name: 'Indigo Lime', colors: ['#6366f1', '#c7d2fe', '#c8f04a'] },
  { id: 'pool-ocean-mint', name: 'Ocean Mint', colors: ['#0d9488', '#99f6e4', '#bae6fd'] },
  { id: 'pool-cobalt-sky', name: 'Cobalt Sky', colors: ['#2563eb', '#93c5fd', '#f5d0fe'] },
  { id: 'pool-amethyst-rose', name: 'Amethyst Rose', colors: ['#7c3aed', '#ddd6fe', '#fbcfe8'] },
  { id: 'pool-amber-coral', name: 'Amber Coral', colors: ['#d97706', '#fde68a', '#fda4af'] },
  { id: 'pool-emerald-cyan', name: 'Emerald Cyan', colors: ['#059669', '#6ee7b7', '#a5f3fc'] },
  { id: 'pool-orchid-peach', name: 'Orchid Peach', colors: ['#9333ea', '#e9d5ff', '#fed7aa'] },
  { id: 'pool-slate-azure', name: 'Slate Azure', colors: ['#475569', '#94a3b8', '#7dd3fc'] },
]

export const DEFAULT_ORB_PALETTE: OrbPalette = CURATED_POOL[0]

function fnv1aHash(value: string): number {
  let hash = 2166136261
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/**
 * 3-tier future-proof Orb palette cascade:
 * 1. Model capability tags (`reasoning`, `flagship`, `budget`) or family tier token in modelId
 * 2. Deterministic FNV-1a hash of `providerId:modelId` into an 8-palette curated pool
 * 3. Fallback default Open Mercato palette when no provider/model is known
 */
export function resolveOrbPalette(input: {
  providerId?: string | null
  modelId?: string | null
  tags?: readonly string[] | null
}): OrbPalette {
  const provider = (input.providerId ?? '').trim().toLowerCase()
  const model = (input.modelId ?? '').trim().toLowerCase()
  if (!provider && !model) return DEFAULT_ORB_PALETTE

  const tagSet = new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()))

  if (
    tagSet.has('reasoning') ||
    /(^|[-_/:])(o1|o3|o4|r1|reasoner|thinking)($|[-_/:.])/.test(model)
  ) {
    return TIER_PALETTES.reasoning
  }
  if (
    tagSet.has('flagship') ||
    /(opus|fable|ultra|astra|max|(^|[-_./:])pro($|[-_./:]))/.test(model)
  ) {
    return TIER_PALETTES.flagship
  }
  if (
    tagSet.has('budget') ||
    /(haiku|mini|nano|flash|lite|luna|small|instant)/.test(model)
  ) {
    return TIER_PALETTES.fast
  }
  if (/(sonnet|gpt-4o|gpt-5($|-\d)|gpt-6|gemini-\d+\.\d+$)/.test(model)) {
    return TIER_PALETTES.balanced
  }

  const key = `${provider}:${model || 'default'}`
  return CURATED_POOL[fnv1aHash(key) % CURATED_POOL.length]
}

export function hexToRgbNormalized(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex
  if (clean.length !== 6) return [0.39, 0.4, 0.95]
  return [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ]
}

export function orbPaletteSwatchStyle(palette: OrbPalette): string {
  const [c1, c2, c3] = palette.colors
  return `radial-gradient(circle at 35% 30%, ${c3}, ${c2} 42%, ${c1})`
}
