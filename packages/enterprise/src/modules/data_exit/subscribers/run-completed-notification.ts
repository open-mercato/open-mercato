import { notifyRequester, type DataExitRunEventPayload } from '../lib/notify'

export const metadata = {
  event: 'data_exit.run.completed',
  persistent: true,
  id: 'data_exit:run-completed-notification',
}

export default async function handle(payload: DataExitRunEventPayload, ctx: { resolve: <T = unknown>(name: string) => T }): Promise<void> {
  await notifyRequester('data_exit.run.completed', payload, ctx)
}
