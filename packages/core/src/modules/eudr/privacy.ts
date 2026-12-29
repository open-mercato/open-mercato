import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    eudr_due_diligence_statements: {
      reason: 'Statutory Reg. (EU) 2023/1115 (EUDR) due diligence statements retained for mandatory regulatory record keeping.',
    },
    eudr_evidence_submissions: {
      reason: 'Statutory Reg. (EU) 2023/1115 (EUDR) evidence submissions (including producer_name, notes, and locations) retained for the mandatory EUDR record-keeping period, then edited or deleted in the UI.',
    },
    eudr_mitigation_actions: {
      reason: 'Statutory Reg. (EU) 2023/1115 (EUDR) risk-mitigation action records retained for mandatory regulatory record keeping.',
    },
    eudr_plots: {
      reason: 'Statutory Reg. (EU) 2023/1115 (EUDR) production plot records (including producer_name, descriptions, and geometries) retained for the mandatory EUDR record-keeping period, then edited or deleted in the UI.',
    },
    eudr_product_mappings: {
      reason: 'Reg. (EU) 2023/1115 (EUDR) commodity and HS-code product classification mappings retained for regulatory compliance; no natural-person data.',
    },
    eudr_risk_assessments: {
      reason: 'Statutory Reg. (EU) 2023/1115 (EUDR) risk assessment records retained for mandatory regulatory record keeping.',
    },
  },
}

export default privacy
