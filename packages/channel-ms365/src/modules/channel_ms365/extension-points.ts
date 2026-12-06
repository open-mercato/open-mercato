import {
  dataTableExtensionHost,
  defineModuleExtensionPoints,
} from '@open-mercato/shared/modules/widgets/extension-points'

export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'channel_ms365',
  hosts: {
    contactsImportTable: dataTableExtensionHost({
      tableId: 'channel_ms365.contacts.import',
      source: 'backend/channel_ms365/contacts-import/page.tsx',
    }),
  },
})

export default extensionPoints
