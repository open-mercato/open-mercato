import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { reportContactPointAuthorizationFailure, reportContactPointUnreadable } from '../errors'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1', entityId: 'person-1' }
const contactValue = 'ada.hill@example.org'

describe('contact point failure reporting', () => {
  let report: jest.Mock
  let release: () => void

  beforeEach(() => {
    report = jest.fn()
    release = registerTelemetryErrorReporter(report)
  })

  afterEach(() => release())

  it('names the error class and its database or system code without the message', () => {
    reportContactPointAuthorizationFailure(Object.assign(new Error(`connection lost for ${contactValue}`), { code: '57P01' }), scope)
    reportContactPointUnreadable(Object.assign(new TypeError(contactValue), { cause: { sqlState: '22P02', detail: contactValue } }), scope)
    reportContactPointAuthorizationFailure({ code: 'ECONNREFUSED', message: contactValue }, scope)

    expect(report.mock.calls.map(([error, context]) => [(error as Error).message, context.attributes])).toEqual([
      ['[internal] customers.contact_point_authorization_failed (Error)', { ...scope, contactPointId: undefined, kind: undefined, errorName: 'Error', errorCode: '57P01' }],
      ['[internal] customers.contact_point_unreadable (TypeError)', { ...scope, contactPointId: undefined, kind: undefined, errorName: 'TypeError', errorCode: '22P02' }],
      ['[internal] customers.contact_point_authorization_failed (Error)', { ...scope, contactPointId: undefined, kind: undefined, errorName: 'Error', errorCode: 'ECONNREFUSED' }],
    ])
    expect(JSON.stringify(report.mock.calls)).not.toContain(contactValue)
  })

  it('drops a name or code that is not a bounded identifier', () => {
    const named = Object.assign(new Error('boom'), { name: contactValue, code: contactValue })
    reportContactPointAuthorizationFailure(named, scope)

    expect(report.mock.calls[0][1].attributes).toEqual({ ...scope, contactPointId: undefined, kind: undefined, errorName: 'Error' })
    expect(JSON.stringify(report.mock.calls)).not.toContain(contactValue)
  })
})
