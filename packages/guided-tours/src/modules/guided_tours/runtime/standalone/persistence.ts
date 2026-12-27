import type { GuidedTourListItem, TourStateResponse } from '../../data/validators'
import { resolveTourConflict } from './conflict'
import type { SaveIntent } from './reducer'
import type { SaveTourStateResult } from './api'

export const STANDALONE_MUTATION_CONTEXT_ID = 'guided_tours.standalone'

export type GuardedRunMutationInput<TResult> = {
  operation: () => Promise<TResult>
  context: Record<string, unknown>
  mutationPayload?: Record<string, unknown>
}

export type GuardedRunMutation = <TResult>(input: GuardedRunMutationInput<TResult>) => Promise<TResult>

export type PersistOutcome =
  | { kind: 'saved'; state: TourStateResponse }
  | { kind: 'adopt'; state: TourStateResponse | null }
  | { kind: 'failed' }

export type TourPersistenceDeps = {
  runMutation: GuardedRunMutation
  putState: (
    tourId: string,
    body: { tourVersion: number; status: SaveIntent['status']; stepKey?: string },
    updatedAt: string | null,
  ) => Promise<SaveTourStateResult>
  fetchTours: () => Promise<GuidedTourListItem[]>
  steps: (tourId: string) => ReadonlyArray<{ key: string }>
  onError?: (error: unknown) => void
}

export type TourPersistence = {
  remember: (state: TourStateResponse | null, tourId: string) => void
  save: (intent: SaveIntent) => Promise<PersistOutcome>
}

const MAX_ATTEMPTS = 2

export function createTourPersistence(deps: TourPersistenceDeps): TourPersistence {
  const versions = new Map<string, string>()
  const conflicts = new Map<string, { state: TourStateResponse | null }>()
  let queue: Promise<unknown> = Promise.resolve()

  const remember = (state: TourStateResponse | null, tourId: string) => {
    if (state?.updatedAt) versions.set(tourId, state.updatedAt)
    else versions.delete(tourId)
  }

  const attempt = (intent: SaveIntent) => {
    const body = {
      tourVersion: intent.tourVersion,
      status: intent.status,
      ...(intent.stepKey ? { stepKey: intent.stepKey } : {}),
    }
    return deps.runMutation({
      operation: () => deps.putState(intent.tourId, body, versions.get(intent.tourId) ?? null),
      context: {
        formId: STANDALONE_MUTATION_CONTEXT_ID,
        resourceKind: 'guided_tours.tour_state',
        resourceId: intent.tourId,
      },
      mutationPayload: { tourId: intent.tourId, ...body },
    })
  }

  const tryAttempt = async (intent: SaveIntent): Promise<SaveTourStateResult> => {
    try {
      return await attempt(intent)
    } catch (error) {
      deps.onError?.(error)
      return { kind: 'failed', status: 0 }
    }
  }

  const run = async (intent: SaveIntent): Promise<PersistOutcome> => {
    for (let index = 0; index < MAX_ATTEMPTS; index += 1) {
      const result = await tryAttempt(intent)
      if (result.kind === 'saved') {
        remember(result.state, intent.tourId)
        return { kind: 'saved', state: result.state }
      }
      if (result.kind === 'failed') return { kind: 'failed' }
      let tour: GuidedTourListItem | undefined
      try {
        tour = (await deps.fetchTours()).find((item) => item.id === intent.tourId)
      } catch (error) {
        deps.onError?.(error)
      }
      if (!tour?.state) {
        conflicts.set(intent.tourId, { state: null })
        return { kind: 'failed' }
      }
      const server = tour.state
      remember(server, intent.tourId)
      const decision = resolveTourConflict(
        { status: intent.status, stepIndex: intent.stepIndex },
        server,
        deps.steps(intent.tourId),
      )
      if (decision === 'adopt') {
        conflicts.set(intent.tourId, { state: server })
        return { kind: 'adopt', state: server }
      }
    }
    return { kind: 'failed' }
  }

  const save = (intent: SaveIntent): Promise<PersistOutcome> => {
    const previous = conflicts.get(intent.tourId)
    const next = queue.then(async (): Promise<PersistOutcome> => {
      const conflict = conflicts.get(intent.tourId)
      if (conflict && conflict !== previous) {
        if (!conflict.state) return { kind: 'failed' }
        if (resolveTourConflict(intent, conflict.state, deps.steps(intent.tourId)) === 'adopt') {
          return { kind: 'adopt', state: conflict.state }
        }
      }
      return run(intent)
    })
    queue = next.catch(() => undefined)
    return next
  }

  return { remember, save }
}
