import { computeLegalDocumentContentHash } from './contentHash'
import { bakeIdentityTokens, type LegalEntityIdentityLike } from './tokens'

export type SampleLegalDocumentKind = 'privacy' | 'terms'

export type ResolvedSampleLegalDocument = {
  id: null
  kind: SampleLegalDocumentKind
  version: 0
  locale: 'en'
  title: string
  markdown: string
  contentHash: string
  isSample: true
}

const SAMPLE_PRIVACY_TEMPLATE = `This sample Privacy Policy describes how {{controllerName}} (registered at {{controllerAddress}}; registration details: {{controllerRegistration}}) processes personal data in connection with this service.

Operators must replace this sample document with their own jurisdiction-specific privacy notice before production use. See also the [Terms of Service](/terms).

## 1. Data Controller

The operator responsible for processing personal data through this service is {{controllerName}}. Contact: {{controllerEmail}}.

## 2. Categories of Personal Data

Depending on how this service is configured and used, the operator may process account contact details, authentication and access logs, support communications, and communication preferences.

## 3. Purposes and Legal Bases

Personal data is processed to provide and secure the service, administer user accounts, respond to inquiries, comply with legal obligations, and—where separately consented—send optional communications.

## 4. Recipients, Retention, and Security

Personal data is shared only with authorized personnel and bound service providers, retained only as long as necessary for the stated purposes or statutory obligations, and protected using appropriate technical and organizational measures.

## 5. Data Subject Rights and Contact

Depending on applicable law, individuals may request access, rectification, erasure, restriction, portability, objection, or withdrawal of consent by contacting {{controllerName}} at {{controllerEmail}} or {{controllerAddress}}.
`

const SAMPLE_TERMS_TEMPLATE = `These sample Terms of Service outline placeholder terms governing access to the service operated by {{controllerName}} (address: {{controllerAddress}}; registration details: {{controllerRegistration}}; contact: {{controllerEmail}}).

Operators must replace this sample document with their own reviewed terms—including applicable governing law, jurisdiction, warranties, and liability provisions—before production use. See also the [Privacy Policy](/privacy).

## 1. Scope of Service

These terms govern access to and use of the service provided by {{controllerName}} to authorized accounts and users.

## 2. Accounts and Acceptable Use

Account administrators are responsible for user access, credential security, and ensuring that use of the service complies with applicable law and does not interfere with service availability or security.

## 3. Customer Data and Confidentiality

Customers retain ownership of data submitted to their accounts. Both parties must protect non-public confidential information exchanged in connection with the service.

## 4. Data Protection

Processing of personal data in connection with the service is described in the [Privacy Policy](/privacy).

## 5. Notices and Contact

Notices and inquiries regarding these terms may be sent to {{controllerName}} at {{controllerEmail}} or {{controllerAddress}}.
`

export const SAMPLE_LEGAL_DOCUMENT_TEMPLATES: Record<
  SampleLegalDocumentKind,
  { title: string; markdown: string }
> = {
  privacy: {
    title: 'Privacy Policy',
    markdown: SAMPLE_PRIVACY_TEMPLATE.trim(),
  },
  terms: {
    title: 'Terms of Service',
    markdown: SAMPLE_TERMS_TEMPLATE.trim(),
  },
}

export function resolveSampleDocument(
  kind: SampleLegalDocumentKind,
  identity?: LegalEntityIdentityLike | null,
): ResolvedSampleLegalDocument {
  const template = SAMPLE_LEGAL_DOCUMENT_TEMPLATES[kind]
  const title = bakeIdentityTokens(template.title, identity)
  const markdown = bakeIdentityTokens(template.markdown, identity)
  const contentHash = computeLegalDocumentContentHash({
    kind,
    version: 0,
    locales: { en: { title, markdown } },
  })
  return {
    id: null,
    kind,
    version: 0,
    locale: 'en',
    title,
    markdown,
    contentHash,
    isSample: true,
  }
}
