import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  // Drafts can contain user input and are kept in browser sessionStorage.
  // Server-side privacy handlers cannot access that storage.
  dataClasses: [],
}

export default privacy
