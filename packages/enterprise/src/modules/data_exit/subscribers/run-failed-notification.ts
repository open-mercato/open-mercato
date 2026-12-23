import { notifyRequester, type DataExitRunEventPayload } from '../lib/notify'

export const metadata = {
  event: 'data_exit.run.failed',
  persistent: true,
  id: 'data_exit:run-failed-notification',
}

export default async function handle(payload: DataExitRunEventPayload, ctx: { resolve: <T = unknown>(name: string) => T }): Promise<void> {
  await notifyRequester('data_exit.run.failed', payload, ctx)
}
