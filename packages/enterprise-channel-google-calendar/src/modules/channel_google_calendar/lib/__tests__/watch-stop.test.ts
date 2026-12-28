import { createGoogleCalendarChannelAdapter } from '../channel-adapter'

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

const input = {
  channelId: 'channel',
  credentials: { accessToken: 'sensitive' },
  scope: { tenantId: 'tenant', organizationId: 'org' },
  channelState: { watchChannelId: 'watch', watchResourceId: 'resource' },
}

beforeEach(() => {
  process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
  mockReportError.mockClear()
})

it.each([404, 410])('ignores a watch that is already gone (%i)', async status => {
  const adapter = createGoogleCalendarChannelAdapter({ transport: async () => new Response(null, { status }) })
  await adapter.unregisterPush(input)
  expect(mockReportError).not.toHaveBeenCalled()
})

it('reports a transport failure without exposing provider details or blocking disconnect', async () => {
  const adapter = createGoogleCalendarChannelAdapter({
    transport: async () => { throw new TypeError('sensitive') },
  })
  await expect(adapter.unregisterPush(input)).resolves.toBeUndefined()
  expect(mockReportError).toHaveBeenCalledWith(
    new Error('[internal] Google Calendar watch cancellation failed'),
    { module: 'channel_google_calendar', code: 'google_calendar_watch_stop_failed' },
  )
})
