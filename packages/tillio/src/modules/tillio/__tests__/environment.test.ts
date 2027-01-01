import { environmentSchema, validateTillioCredentials } from '../lib/environment'

const credentials = { apiUrl: 'https://example.test', apiKey: 'fixture' }

describe('Tillio time zone', () => {
  it.each(['', '  ', undefined])('omits a blank zone (%p) on save and on read', (timeZone) => {
    expect(validateTillioCredentials({ ...credentials, timeZone })).toEqual({ credentials })
    expect(environmentSchema.parse({ ...credentials, timeZone }).timeZone).toBeUndefined()
  })

  it('validates explicit time zones and identifies the field on failure', () => {
    expect(validateTillioCredentials({ timeZone: ' Europe/Warsaw ' })).toEqual({ credentials: { timeZone: 'Europe/Warsaw' } })
    expect(validateTillioCredentials({ timeZone: 'Invalid/Zone' })).toEqual({ errorKey: 'tillio.credentials.timeZone.invalid', field: 'timeZone' })
  })
})
