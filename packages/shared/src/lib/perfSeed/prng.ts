import { createHash } from 'node:crypto'
import type { SeedScope } from './types'

export type Rng = {
  next: () => number
  int: (min: number, max: number) => number
  between: (min: number, max: number) => number
  chance: (probability: number) => boolean
  pick: <T>(items: readonly T[]) => T
  weighted: (weights: readonly number[]) => number
  zipf: (size: number, exponent?: number) => number
  distinctIndices: (size: number, count: number, pickIndex: () => number) => number[]
}

export function hashSeed(input: string | number): number {
  const digest = createHash('sha256').update(String(input)).digest()
  return digest.readUInt32BE(0) || 1
}

export function createRng(seed: string | number): Rng {
  let state = typeof seed === 'number' ? seed >>> 0 : hashSeed(seed)

  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x100000000
  }

  const int = (min: number, max: number): number => {
    if (max <= min) return min
    return min + Math.floor(next() * (max - min + 1))
  }

  const between = (min: number, max: number): number => min + next() * (max - min)

  const chance = (probability: number): boolean => next() < probability

  const pick = <T>(items: readonly T[]): T => {
    if (!items.length) {
      throw new Error('[internal] perfSeed: cannot pick from an empty array')
    }
    return items[Math.floor(next() * items.length)]
  }

  const weighted = (weights: readonly number[]): number => {
    if (!weights.length) {
      throw new Error('[internal] perfSeed: cannot select weighted index from an empty array')
    }
    let total = 0
    for (const weight of weights) {
      if (!Number.isFinite(weight) || weight < 0) {
        throw new Error('[internal] perfSeed: weighted selection requires non-negative finite weights')
      }
      total += weight
    }
    if (!(total > 0)) {
      throw new Error('[internal] perfSeed: weighted selection requires a positive total weight')
    }
    let cursor = next() * total
    for (let index = 0; index < weights.length; index += 1) {
      cursor -= weights[index]
      if (cursor < 0) return index
    }
    return weights.length - 1
  }

  const zipf = (size: number, exponent = 1.1): number => {
    if (size <= 1) return 0
    const uniform = Math.max(next(), 1e-12)
    const rank = Math.floor(Math.pow(uniform, exponent) * size)
    return Math.min(size - 1, Math.max(0, rank))
  }

  const distinctIndices = (size: number, count: number, pickIndex: () => number): number[] => {
    const safeSize = Math.max(0, size)
    const target = Math.min(safeSize, Math.max(0, count))
    const chosen = new Set<number>()
    let attempts = 0
    while (chosen.size < target && attempts < target * 8 + 16) {
      const candidate = pickIndex()
      if (Number.isInteger(candidate) && candidate >= 0 && candidate < safeSize) {
        chosen.add(candidate)
      }
      attempts += 1
    }
    for (let fallback = 0; chosen.size < target && fallback < safeSize; fallback += 1) {
      chosen.add(fallback)
    }
    return Array.from(chosen)
  }

  return { next, int, between, chance, pick, weighted, zipf, distinctIndices }
}

export function zipfWeights(size: number, exponent = 1.1): number[] {
  const safeSize = Math.max(0, size)
  return Array.from({ length: safeSize }, (_, rank) => 1 / Math.pow(rank + 1, exponent))
}

export function uuidV5(namespace: string, name: string): string {
  const digest = createHash('sha256').update(`${namespace}:${name}`).digest()
  digest[6] = (digest[6] & 0x0f) | 0x50
  digest[8] = (digest[8] & 0x3f) | 0x80
  const hex = digest.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function seedRecordId(namespace: string, ...parts: readonly (string | number)[]): string {
  return uuidV5(namespace, parts.map((part) => String(part)).join(':'))
}

export function createSeedNamespace(input: {
  suite: string
  profile: string
  seed: number
  scope: SeedScope
}): string {
  return `${input.suite}|${input.profile}|${input.seed}|${input.scope.tenantId}|${input.scope.organizationId}`
}
