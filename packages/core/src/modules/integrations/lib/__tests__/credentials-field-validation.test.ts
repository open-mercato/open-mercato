/** @jest-environment node */

import type { IntegrationCredentialsSchema } from '@open-mercato/shared/modules/integrations/types'
import {
  collectCredentialFieldValidationErrors,
  collectCredentialUrlValidationErrors,
  isEmailCredentialField,
  isValidCredentialEmail,
  isValidCredentialUrl,
} from '../credentials-field-validation'
import { MASKED_SECRET_VALUE } from '../credentials-masking'

describe('isValidCredentialUrl', () => {
  it('accepts valid http(s) URLs', () => {
    expect(isValidCredentialUrl('https://your-instance.cloud.akeneo.com')).toBe(true)
    expect(isValidCredentialUrl('http://example.com')).toBe(true)
    expect(isValidCredentialUrl('https://example.com:8443/path?query=1')).toBe(true)
  })

  it('rejects script fragments and malformed URLs from the bug report', () => {
    expect(isValidCredentialUrl('<script>alert(1)</script>')).toBe(false)
    expect(isValidCredentialUrl('http://example.com<script>alert(1)</script>')).toBe(false)
  })

  it('rejects arbitrary text and non-http protocols', () => {
    expect(isValidCredentialUrl('not a url')).toBe(false)
    expect(isValidCredentialUrl('example.com')).toBe(false)
    expect(isValidCredentialUrl('javascript:alert(1)')).toBe(false)
    expect(isValidCredentialUrl('ftp://example.com')).toBe(false)
    expect(isValidCredentialUrl('')).toBe(false)
  })

  it('rejects URLs containing embedded credentials', () => {
    expect(isValidCredentialUrl('https://user:token@example.com/path')).toBe(false)
    expect(isValidCredentialUrl('https://user@example.com/path')).toBe(false)
  })
})

describe('collectCredentialUrlValidationErrors', () => {
  const schema: IntegrationCredentialsSchema = {
    fields: [
      { key: 'apiUrl', label: 'Akeneo URL', type: 'url', required: true },
      { key: 'clientId', label: 'Client ID', type: 'text', required: true },
      { key: 'clientSecret', label: 'Client Secret', type: 'secret', required: true },
    ],
  }

  it('flags an invalid url field with a field-keyed message', () => {
    const errors = collectCredentialUrlValidationErrors(schema, {
      apiUrl: '<script>alert(1)</script>',
      clientId: 'abc',
      clientSecret: 'def',
    })
    expect(errors).toEqual({ apiUrl: 'Akeneo URL must be a valid http(s) URL.' })
  })

  it('returns no errors for a valid url', () => {
    const errors = collectCredentialUrlValidationErrors(schema, {
      apiUrl: 'https://your-instance.cloud.akeneo.com',
      clientId: 'abc',
    })
    expect(errors).toEqual({})
  })

  it('skips empty/absent url values (required-ness is enforced elsewhere)', () => {
    expect(collectCredentialUrlValidationErrors(schema, { apiUrl: '' })).toEqual({})
    expect(collectCredentialUrlValidationErrors(schema, { apiUrl: '   ' })).toEqual({})
    expect(collectCredentialUrlValidationErrors(schema, {})).toEqual({})
  })

  it('does not validate non-url field types as URLs', () => {
    const errors = collectCredentialUrlValidationErrors(schema, {
      clientId: 'not-a-url',
      clientSecret: '<script>alert(1)</script>',
    })
    expect(errors).toEqual({})
  })

  it('supports a custom message builder', () => {
    const errors = collectCredentialUrlValidationErrors(
      schema,
      { apiUrl: 'broken' },
      (field) => `bad:${field.key}`,
    )
    expect(errors).toEqual({ apiUrl: 'bad:apiUrl' })
  })

  it('returns no errors when the schema is undefined', () => {
    expect(collectCredentialUrlValidationErrors(undefined, { apiUrl: 'broken' })).toEqual({})
  })
})

describe('isValidCredentialEmail', () => {
  it('accepts valid plain email addresses', () => {
    expect(isValidCredentialEmail('no-reply@example.com')).toBe(true)
    expect(isValidCredentialEmail('ops+alerts@sub.domain.co.uk')).toBe(true)
  })

  it('rejects malformed addresses, whitespace padding, and display names', () => {
    expect(isValidCredentialEmail('NOT-AN-EMAIL-1234')).toBe(false)
    expect(isValidCredentialEmail('missing-domain@')).toBe(false)
    expect(isValidCredentialEmail('@missing-local.com')).toBe(false)
    expect(isValidCredentialEmail('no-tld@localhost')).toBe(false)
    expect(isValidCredentialEmail(' ok@example.com ')).toBe(false)
    expect(isValidCredentialEmail('Sender <ok@example.com>')).toBe(false)
    expect(isValidCredentialEmail('')).toBe(false)
  })
})

describe('isEmailCredentialField', () => {
  it('matches canonical email keys declared as text', () => {
    expect(isEmailCredentialField({ key: 'fromAddress', label: 'From address', type: 'text', required: true })).toBe(true)
    expect(isEmailCredentialField({ key: 'from_email', label: 'From email', type: 'text' })).toBe(true)
    expect(isEmailCredentialField({ key: 'replyToAddress', label: 'Reply-to', type: 'text' })).toBe(true)
    expect(isEmailCredentialField({ key: 'senderEmail', label: 'Sender', type: 'text' })).toBe(true)
  })

  it('ignores non-email text keys and non-text field types', () => {
    expect(isEmailCredentialField({ key: 'region', label: 'AWS region', type: 'text' })).toBe(false)
    expect(isEmailCredentialField({ key: 'fromAddress', label: 'From secret', type: 'secret' })).toBe(false)
    expect(isEmailCredentialField({ key: 'apiUrl', label: 'API URL', type: 'url' })).toBe(false)
  })
})

describe('collectCredentialFieldValidationErrors', () => {
  const emailSchema: IntegrationCredentialsSchema = {
    fields: [
      { key: 'region', label: 'AWS region', type: 'text', required: true },
      { key: 'fromAddress', label: 'From address', type: 'text', required: true },
      { key: 'apiKey', label: 'API key', type: 'secret', required: true },
      {
        key: 'tls',
        label: 'TLS mode',
        type: 'select',
        required: true,
        options: [
          { value: 'tls', label: 'TLS' },
          { value: 'starttls', label: 'STARTTLS' },
        ],
      },
      { key: 'sandbox', label: 'Sandbox', type: 'boolean', required: true },
    ],
  }

  it('rejects invalid email format without echoing the submitted value', () => {
    const errors = collectCredentialFieldValidationErrors(emailSchema, {
      region: 'eu-west-2',
      fromAddress: 'NOT-AN-EMAIL-1234',
      apiKey: 'secret-token-value',
    })
    expect(errors).toEqual({ fromAddress: 'From address must be a valid email address.' })
    expect(JSON.stringify(errors)).not.toContain('NOT-AN-EMAIL-1234')
    expect(JSON.stringify(errors)).not.toContain('secret-token-value')
  })

  it('rejects invalid select options and wrong primitive types', () => {
    const errors = collectCredentialFieldValidationErrors(emailSchema, {
      region: 123,
      fromAddress: 'ok@example.com',
      apiKey: true,
      tls: 'invalid-mode',
      sandbox: 'yes',
    })
    expect(errors).toEqual({
      region: 'Enter a valid value.',
      apiKey: 'Enter a valid value.',
      tls: 'Select one of the available options.',
      sandbox: 'Select a valid value.',
    })
  })

  it('skips format/type checks for masked secret sentinels', () => {
    const errors = collectCredentialFieldValidationErrors(emailSchema, {
      region: 'eu-west-2',
      fromAddress: 'ok@example.com',
      apiKey: MASKED_SECRET_VALUE,
      tls: 'starttls',
      sandbox: false,
    })
    expect(errors).toEqual({})
  })

  it('enforces explicit empty/null required fields including secrets while preserving omission and optional secret clearing', () => {
    const schemaWithOptionalSecret: IntegrationCredentialsSchema = {
      fields: [
        ...emailSchema.fields,
        { key: 'optionalToken', label: 'Optional token', type: 'secret', required: false },
      ],
    }

    expect(
      collectCredentialFieldValidationErrors(
        schemaWithOptionalSecret,
        { region: '', fromAddress: '   ', tls: null, sandbox: null, apiKey: '', optionalToken: '' },
        { rejectExplicitEmptyRequired: true },
      ),
    ).toEqual({
      region: 'AWS region is required.',
      fromAddress: 'From address is required.',
      apiKey: 'API key is required.',
      tls: 'TLS mode is required.',
      sandbox: 'Sandbox is required.',
    })

    // Explicit blank required secret is rejected even if also listed in preservedSecretFields
    expect(
      collectCredentialFieldValidationErrors(
        schemaWithOptionalSecret,
        { apiKey: '   ' },
        { rejectExplicitEmptyRequired: true, preservedSecretFields: { apiKey: true } },
      ),
    ).toEqual({
      apiKey: 'API key is required.',
    })

    // Omitted fields remain valid for partial API updates
    expect(
      collectCredentialFieldValidationErrors(
        schemaWithOptionalSecret,
        { region: 'eu-west-2' },
        { rejectExplicitEmptyRequired: true },
      ),
    ).toEqual({})
  })

  it('enforces all visible required fields in full-form mode and respects preservedSecretFields and visibleWhen', () => {
    const conditionalSchema: IntegrationCredentialsSchema = {
      fields: [
        {
          key: 'mode',
          label: 'Mode',
          type: 'select',
          required: true,
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
        { key: 'secretA', label: 'Secret A', type: 'secret', required: true, visibleWhen: { field: 'mode', equals: 'a' } },
        { key: 'emailB', label: 'Email B', type: 'text', required: true, visibleWhen: { field: 'mode', equals: 'b' } },
        { key: 'fromAddress', label: 'From address', type: 'text', required: true },
      ],
    }

    expect(
      collectCredentialFieldValidationErrors(
        conditionalSchema,
        { mode: 'a', fromAddress: '' },
        { requireAllVisibleFields: true, preservedSecretFields: { secretA: true } },
      ),
    ).toEqual({ fromAddress: 'From address is required.' })

    expect(
      collectCredentialFieldValidationErrors(
        conditionalSchema,
        { mode: 'a', fromAddress: 'ok@example.com' },
        { requireAllVisibleFields: true, preservedSecretFields: { secretA: false } },
      ),
    ).toEqual({ secretA: 'Secret A is required.' })

    expect(
      collectCredentialFieldValidationErrors(
        conditionalSchema,
        { mode: 'a', secretA: '   ', fromAddress: 'ok@example.com' },
        { requireAllVisibleFields: true, preservedSecretFields: { secretA: true } },
      ),
    ).toEqual({ secretA: 'Secret A is required.' })

    expect(
      collectCredentialFieldValidationErrors(
        conditionalSchema,
        { mode: 'b', emailB: 'x', fromAddress: 'ok@example.com' },
        { requireAllVisibleFields: true },
      ),
    ).toEqual({})
  })

  it('rejects values exceeding 20,000 characters and skips oauth/ssh_keypair fields', () => {
    const schema: IntegrationCredentialsSchema = {
      fields: [
        { key: 'region', label: 'Region', type: 'text', required: true },
        { key: 'oauthToken', label: 'OAuth', type: 'oauth', required: true },
        { key: 'sshKey', label: 'SSH Key', type: 'ssh_keypair', required: true },
      ],
    }
    const errors = collectCredentialFieldValidationErrors(
      schema,
      { region: 'a'.repeat(20_001) },
      { requireAllVisibleFields: true },
    )
    expect(errors).toEqual({ region: 'Value is too long.' })
  })
})
