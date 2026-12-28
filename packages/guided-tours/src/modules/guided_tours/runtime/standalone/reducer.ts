import type { GuidedTourListItem, TourStateResponse, TourStateStatus } from '../../data/validators'

export type EngineTour = Pick<GuidedTourListItem, 'id' | 'version' | 'steps'>

export type EngineStatus = 'idle' | 'running' | 'completed'

export type AnchorStatus = 'resolving' | 'found' | 'missing'

export type SaveIntent = {
  tourId: string
  tourVersion: number
  status: TourStateStatus
  stepKey?: string
  stepIndex: number
}

export type TourEngineState = {
  tour: EngineTour | null
  stepIndex: number
  status: EngineStatus
  anchor: AnchorStatus
  revision: number
  pendingSave: SaveIntent | null
}

export type TourEngineAction =
  | { type: 'start'; tour: EngineTour; stepKey?: string | null; persist?: boolean }
  | { type: 'next' }
  | { type: 'back' }
  | { type: 'skip' }
  | { type: 'advance'; stepKey: string }
  | { type: 'dismiss' }
  | { type: 'close' }
  | { type: 'anchorFound'; revision: number }
  | { type: 'anchorMissing'; revision: number }
  | { type: 'adopt'; state: TourStateResponse | null }

export const initialTourEngineState: TourEngineState = {
  tour: null,
  stepIndex: 0,
  status: 'idle',
  anchor: 'resolving',
  revision: 0,
  pendingSave: null,
}

export function stepIndexOf(tour: EngineTour, stepKey: string | null | undefined): number {
  if (!stepKey) return 0
  const index = tour.steps.findIndex((step) => step.key === stepKey)
  return index < 0 ? 0 : index
}

function intent(tour: EngineTour, status: TourStateStatus, stepIndex: number): SaveIntent {
  const step = tour.steps[stepIndex]
  return {
    tourId: tour.id,
    tourVersion: tour.version,
    status,
    stepIndex,
    ...(step ? { stepKey: step.key } : {}),
  }
}

function moveTo(state: TourEngineState, tour: EngineTour, stepIndex: number): TourEngineState {
  return {
    tour,
    stepIndex,
    status: 'running',
    anchor: 'resolving',
    revision: state.revision + 1,
    pendingSave: intent(tour, 'in_progress', stepIndex),
  }
}

function forward(state: TourEngineState): TourEngineState {
  const tour = state.tour
  if (!tour || state.status !== 'running') return state
  const lastIndex = tour.steps.length - 1
  if (state.stepIndex >= lastIndex) {
    return {
      ...state,
      status: 'completed',
      revision: state.revision + 1,
      pendingSave: intent(tour, 'completed', lastIndex),
    }
  }
  return moveTo(state, tour, state.stepIndex + 1)
}

function adopt(state: TourEngineState, server: TourStateResponse | null): TourEngineState {
  const tour = state.tour
  if (!tour || !server || server.tourId !== tour.id) return { ...state, pendingSave: null }
  if (server.status !== 'in_progress') {
    return { ...state, status: 'idle', revision: state.revision + 1, pendingSave: null }
  }
  const stepIndex = stepIndexOf(tour, server.stepKey)
  if (state.status === 'running' && stepIndex === state.stepIndex) return { ...state, pendingSave: null }
  return { ...state, stepIndex, status: 'running', anchor: 'resolving', revision: state.revision + 1, pendingSave: null }
}

export function tourEngineReducer(state: TourEngineState, action: TourEngineAction): TourEngineState {
  switch (action.type) {
    case 'start': {
      if (action.tour.steps.length === 0) return state
      const started = moveTo(state, action.tour, stepIndexOf(action.tour, action.stepKey))
      return action.persist === false ? { ...started, pendingSave: null } : started
    }
    case 'next':
    case 'skip':
      return forward(state)
    case 'advance': {
      const step = state.tour?.steps[state.stepIndex]
      if (!step || step.key !== action.stepKey) return state
      return forward(state)
    }
    case 'back': {
      if (!state.tour || state.status !== 'running' || state.stepIndex === 0) return state
      return moveTo(state, state.tour, state.stepIndex - 1)
    }
    case 'dismiss': {
      if (!state.tour || state.status !== 'running') return state
      return {
        ...state,
        status: 'idle',
        revision: state.revision + 1,
        pendingSave: intent(state.tour, 'dismissed', state.stepIndex),
      }
    }
    case 'close': {
      if (state.status !== 'completed') return state
      return { ...state, status: 'idle', revision: state.revision + 1, pendingSave: null }
    }
    case 'anchorFound':
    case 'anchorMissing': {
      if (action.revision !== state.revision || state.status !== 'running') return state
      return { ...state, anchor: action.type === 'anchorFound' ? 'found' : 'missing', pendingSave: null }
    }
    case 'adopt':
      return adopt(state, action.state)
  }
}
