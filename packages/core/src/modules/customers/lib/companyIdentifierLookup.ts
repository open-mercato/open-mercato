import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'

function lookupArgs(value: string, organizationId: string): [string, string] {
  return [Buffer.from(value, 'utf8').toString('hex'), `customers:customer_company_identifier.value:${organizationId.toLowerCase()}`]
}

export function hashCompanyIdentifier(value: string, organizationId: string): string | null {
  const digest = hashForLookup(...lookupArgs(value, organizationId))
  return digest.startsWith('v2:') ? digest : null
}

export function companyIdentifierHashCandidates(value: string, organizationId: string): string[] {
  return lookupHashCandidates(...lookupArgs(value, organizationId)).filter((digest) => digest.startsWith('v2:'))
}
