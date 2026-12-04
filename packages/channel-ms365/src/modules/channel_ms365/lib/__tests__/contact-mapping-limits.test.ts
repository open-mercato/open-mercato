import type { z } from 'zod'
import { companyCreateSchema, personCreateSchema } from '@open-mercato/core/modules/customers/data/validators'
import {
  COMPANY_DOMAIN_MAX_LENGTH,
  DEPARTMENT_MAX_LENGTH,
  DISPLAY_NAME_MAX_LENGTH,
  EMAIL_MAX_LENGTH,
  JOB_TITLE_MAX_LENGTH,
  PERSON_NAME_MAX_LENGTH,
  PHONE_MAX_LENGTH,
} from '../contact-mapping'

function hasTooBigIssue(schema: z.ZodType, value: string): boolean {
  const result = schema.safeParse(value)
  return !result.success && result.error.issues.some((issue) => issue.code === 'too_big')
}

describe('contact mapping limits mirror the customers create schemas', () => {
  const person = personCreateSchema.shape
  const company = companyCreateSchema.shape
  it.each([
    ['person firstName', person.firstName, PERSON_NAME_MAX_LENGTH],
    ['person lastName', person.lastName, PERSON_NAME_MAX_LENGTH],
    ['person displayName', person.displayName, DISPLAY_NAME_MAX_LENGTH],
    ['person jobTitle', person.jobTitle, JOB_TITLE_MAX_LENGTH],
    ['person department', person.department, DEPARTMENT_MAX_LENGTH],
    ['person primaryEmail', person.primaryEmail, EMAIL_MAX_LENGTH],
    ['person primaryPhone', person.primaryPhone, PHONE_MAX_LENGTH],
    ['company displayName', company.displayName, DISPLAY_NAME_MAX_LENGTH],
    ['company domain', company.domain, COMPANY_DOMAIN_MAX_LENGTH],
  ] as const)('%s accepts the mirrored maximum and rejects one more character', (_label, schema, max) => {
    expect(hasTooBigIssue(schema as z.ZodType, 'a'.repeat(max))).toBe(false)
    expect(hasTooBigIssue(schema as z.ZodType, 'a'.repeat(max + 1))).toBe(true)
  })
})
