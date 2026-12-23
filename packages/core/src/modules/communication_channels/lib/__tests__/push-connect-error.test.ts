import { resolvePushConnectErrorMessage, resolvePushConnectFieldErrors } from '../push-connect-error'
import enMessages from '../../i18n/en.json'
import plMessages from '../../i18n/pl.json'

const dict = enMessages as Record<string, string>
const plDict = plMessages as Record<string, string>

// Mirrors the real `useT` contract: `dict[key] ?? fallback`.
const translate = (key: string, fallback: string): string => dict[key] ?? fallback
const translatePl = (key: string, fallback: string): string => plDict[key] ?? fallback

const GENERIC = dict['communication_channels.push.connect.failed']

describe('resolvePushConnectErrorMessage', () => {
  it('maps each error code the connect routes return to its localized message', () => {
    for (const code of [
      'provider_not_tenant_scoped',
      'mailbox_already_connected',
      'wrong_scope_for_route',
    ]) {
      const key = `communication_channels.push.connect.errors.${code}`
      // The locale file must ship the key so the failure path is not English-only.
      expect(dict[key]).toBeTruthy()
      const message = resolvePushConnectErrorMessage(translate, { code })
      expect(message).toBe(dict[key])
      expect(message).not.toBe(GENERIC)
    }
  })

  it('falls back to the generic message when the response carries no code', () => {
    expect(resolvePushConnectErrorMessage(translate, undefined)).toBe(GENERIC)
    expect(resolvePushConnectErrorMessage(translate, {})).toBe(GENERIC)
    expect(resolvePushConnectErrorMessage(translate, { code: null })).toBe(GENERIC)
  })

  it('falls back to the generic message for an unknown code (no matching key)', () => {
    expect(resolvePushConnectErrorMessage(translate, { code: 'totally_unknown_code' })).toBe(GENERIC)
  })
})

describe('resolvePushConnectFieldErrors', () => {
  it('localizes SES credential and server-identity error codes in non-English locales while preserving the env var name', () => {
    const resolved = resolvePushConnectFieldErrors(translatePl, {
      fieldErrors: {
        region: 'AWS region must be a valid AWS region identifier (e.g. eu-west-2)',
        fromAddress: 'From address must be a valid email',
        _form: 'Amazon SES channels use the server AWS identity, which is disabled by default.',
      },
      fieldErrorCodes: {
        region: 'invalid_aws_region',
        fromAddress: 'invalid_email',
        _form: 'server_identity_disabled',
      },
    })

    expect(resolved.region).toBe(plDict['communication_channels.push.connect.errors.fields.invalid_aws_region'])
    expect(resolved.fromAddress).toBe(plDict['communication_channels.push.connect.errors.fields.invalid_email'])
    expect(resolved._form).toBe(plDict['communication_channels.push.connect.errors.fields.server_identity_disabled'])
    expect(resolved._form).toContain('OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true')
  })
})
