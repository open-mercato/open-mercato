import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import type { ReferencedStatementValue } from '../../../components/formConfig'

export function normalizeReferencedStatements(rows: ReferencedStatementValue[], message: string): ReferencedStatementValue[] {
  return rows.map((row) => {
    const referenceNumber = row.referenceNumber.trim()
    if (!referenceNumber) {
      throw createCrudFormError(message, { referencedStatements: message })
    }
    const verificationNumber = row.verificationNumber?.trim()
    return verificationNumber ? { referenceNumber, verificationNumber } : { referenceNumber }
  })
}
