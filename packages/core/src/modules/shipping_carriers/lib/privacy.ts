import type {
  PrivacyCountResult,
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyExportResult,
  PrivacyHandler,
  PrivacyRequest,
} from '@open-mercato/shared/modules/privacy'

export function createShippingCarriersPrivacyHandler(): PrivacyHandler {
  return {
    async countSubject(_request: PrivacyRequest): Promise<PrivacyCountResult> {
      return { sections: [], files: 0 }
    },

    async exportSubject(_request: PrivacyRequest): Promise<PrivacyExportResult> {
      return { sections: [] }
    },

    async eraseSubject(_request: PrivacyRequest, _opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      return {
        deleted: 0,
        anonymized: 0,
        retained: [],
        touched: [],
        filesToDelete: [],
        deletedRefs: [],
        anonymizedRefs: [],
        blockers: [],
        tableBreakdown: [],
      }
    },
  }
}
