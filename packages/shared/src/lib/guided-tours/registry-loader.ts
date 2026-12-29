import type { TourAnchorDefinition } from './registry'
import type { ResolvedGuidedTourDefinition } from './tour-definition'

export type TourAnchorRegistryEntry = { moduleId: string; anchors: TourAnchorDefinition[] }

export type GuidedTourRegistryEntry = { moduleId: string; tours: ResolvedGuidedTourDefinition[] }

export type GuidedTourRegistries = {
  tourAnchorEntries: TourAnchorRegistryEntry[]
  guidedTourEntries: GuidedTourRegistryEntry[]
}

export type GuidedTourRegistryLoader = () => Promise<GuidedTourRegistries>

type RegistryLoaderState = {
  loader: GuidedTourRegistryLoader | null
  pending: Promise<GuidedTourRegistries> | null
}

const STATE_KEY = Symbol.for('@open-mercato/shared/guided-tours/registry-loader')

type GlobalWithRegistryLoaderState = typeof globalThis & { [STATE_KEY]?: RegistryLoaderState }

function state(): RegistryLoaderState {
  const scope = globalThis as GlobalWithRegistryLoaderState
  if (!scope[STATE_KEY]) scope[STATE_KEY] = { loader: null, pending: null }
  return scope[STATE_KEY]
}

export function registerGuidedTourRegistryLoader(loader: GuidedTourRegistryLoader): void {
  const current = state()
  if (current.loader === loader) return
  current.loader = loader
  current.pending = null
}

export function hasGuidedTourRegistryLoader(): boolean {
  return state().loader !== null
}

export function loadGuidedTourRegistries(): Promise<GuidedTourRegistries> {
  const current = state()
  if (current.pending) return current.pending
  const loader = current.loader
  if (!loader) return Promise.resolve({ tourAnchorEntries: [], guidedTourEntries: [] })
  const promise = loader()
    .then((loaded) => ({
      tourAnchorEntries: loaded.tourAnchorEntries ?? [],
      guidedTourEntries: loaded.guidedTourEntries ?? [],
    }))
    .catch((error: unknown) => {
      if (current.pending === promise) current.pending = null
      throw error
    })
  current.pending = promise
  return promise
}

/** @__internal Test-only hook — forget the registered loader and memoised result. */
export function resetGuidedTourRegistryLoaderForTests(): void {
  const current = state()
  current.loader = null
  current.pending = null
}
