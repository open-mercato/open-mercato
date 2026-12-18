import { setTimeout as wait } from 'node:timers/promises'

const coordinatorStartupErrors = [
  'COORDINATOR_LOAD_IN_PROGRESS',
  'COORDINATOR_NOT_AVAILABLE',
  'NOT_COORDINATOR',
]

export async function waitForKafkaGroupCoordinator(admin, groups) {
  const deadline = AbortSignal.timeout(15_000)
  while (true) {
    try {
      await admin.describeGroups({ groups })
      return
    } catch (error) {
      const retryable = coordinatorStartupErrors.some((code) =>
        error?.apiId === code || error?.findBy?.('apiId', code),
      )
      if (!retryable || deadline.aborted) throw error
    }
    await wait(100)
  }
}
