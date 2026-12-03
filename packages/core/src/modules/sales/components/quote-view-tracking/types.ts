export type QuoteViewTrackingMode = 'off' | 'notice' | 'consent'

export type QuoteViewTrackingBlock = {
  mode: QuoteViewTrackingMode
  controllerName: string
  privacyPolicyUrl: string | null
  retentionDays: number
  objected: boolean
}

export type QuoteViewTrackingRefetchResult =
  | { status: 'ok'; viewTracking: QuoteViewTrackingBlock }
  | { status: 'invalid' }
  | { status: 'error' }

export type QuoteViewTrackerDecision = 'none' | 'allowed' | 'acknowledged' | 'declined' | 'objected'

export type QuoteViewTrackerOptions = {
  viewTracking: QuoteViewTrackingBlock | null | undefined
  startUrl: string
  startBody?: Record<string, unknown>
  objectionUrl: string
  objectionBody?: Record<string, unknown>
  refetchViewTracking: () => Promise<QuoteViewTrackingRefetchResult>
  pulseBaseUrl?: string
  enabled?: boolean
}

export type QuoteViewTrackerApi = {
  viewTracking: QuoteViewTrackingBlock | null
  decision: QuoteViewTrackerDecision
  linkInvalid: boolean
  choiceNotSaved: boolean
  busy: boolean
  hasVisit: boolean
  recordingStopped?: boolean
  allow: () => void
  decline: () => void
  acknowledge: () => void
  object: () => Promise<boolean>
}
