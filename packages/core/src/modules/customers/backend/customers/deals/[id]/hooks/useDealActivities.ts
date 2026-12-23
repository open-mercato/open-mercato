import {
  usePlannedActivities,
  type LoadPlannedActivitiesOptions,
  type UsePlannedActivitiesResult,
} from '../../../../../components/detail/hooks/usePlannedActivities'
import type { GuardedMutationRunner } from './types'

export type { LoadPlannedActivitiesOptions }

type UseDealActivitiesOptions = {
  dealId: string
  runMutationWithContext: GuardedMutationRunner
  onMutationSuccess?: () => void | Promise<void>
}

export type UseDealActivitiesResult = UsePlannedActivitiesResult

export function useDealActivities({
  dealId,
  runMutationWithContext,
  onMutationSuccess,
}: UseDealActivitiesOptions): UseDealActivitiesResult {
  return usePlannedActivities({
    scope: { dealId },
    includeTasks: true,
    runMutationWithContext,
    onMutationSuccess,
    logContext: 'customers.deals.detail',
  })
}
