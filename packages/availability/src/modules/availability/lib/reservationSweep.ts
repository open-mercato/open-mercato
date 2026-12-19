import type { Resolver } from './reservationCommands'

export type ExpireReservationsResult = { expiredCount: number; failedCount: number }

export type ReconcileReservationsResult = {
  releasedHolds: number
  orphanWmsReleased: number
  convertedHolds: number
  reportedCommittedHolds: number
  failedRepairs: number
}

export async function expireAvailabilityReservations(
  _container: Resolver,
  _input: { tenantId: string },
  _now: Date = new Date(),
): Promise<ExpireReservationsResult> {
  return { expiredCount: 0, failedCount: 0 }
}

export async function reconcileAvailabilityReservations(
  _container: Resolver,
  _input: { tenantId: string },
  _now: Date = new Date(),
): Promise<ReconcileReservationsResult> {
  return { releasedHolds: 0, orphanWmsReleased: 0, convertedHolds: 0, reportedCommittedHolds: 0, failedRepairs: 0 }
}
