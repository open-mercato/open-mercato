import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getStorageProviderCatalogAsync } from '@open-mercato/shared/lib/storage/storage-host'
import { getAttachmentOcrDeploymentSnapshot } from '../../../../lib/ocrHost'
import { isPartitionSettingsLocked } from '../../../../lib/partitions'
import AttachmentsConfigurationPage from '../page'

jest.mock('@open-mercato/ui/backend/Page', () => ({ Page: 'div', PageBody: 'div' }))
jest.mock('@open-mercato/ui/primitives/alert', () => ({ Alert: 'div', AlertTitle: 'h2', AlertDescription: 'div' }))
jest.mock('../../../../components/AttachmentPartitionSettings', () => ({ AttachmentPartitionSettings: 'div' }))
jest.mock('../../../../lib/partitions', () => ({ isPartitionSettingsLocked: jest.fn() }))
jest.mock('../../../../lib/ocrHost', () => ({ getAttachmentOcrDeploymentSnapshot: jest.fn() }))
jest.mock('@open-mercato/shared/lib/storage/storage-host', () => ({ getStorageProviderCatalogAsync: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: jest.fn() }))

describe('AttachmentsConfigurationPage', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(resolveTranslations as jest.Mock).mockResolvedValue({ t: (key: string) => key })
  })

  it('starts the catalog, OCR and translations together', async () => {
    jest.mocked(isPartitionSettingsLocked).mockReturnValue(false)
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    ;(getStorageProviderCatalogAsync as jest.Mock).mockReturnValue(pending.then(() => []))
    ;(getAttachmentOcrDeploymentSnapshot as jest.Mock).mockReturnValue(pending.then(() => null))
    const page = AttachmentsConfigurationPage()
    expect(getStorageProviderCatalogAsync).toHaveBeenCalledTimes(1)
    expect(getAttachmentOcrDeploymentSnapshot).toHaveBeenCalledTimes(1)
    expect(resolveTranslations).toHaveBeenCalledTimes(1)
    finish()
    await page
  })

  it('only loads translations when partitions are locked', async () => {
    jest.mocked(isPartitionSettingsLocked).mockReturnValue(true)
    await AttachmentsConfigurationPage()
    expect(resolveTranslations).toHaveBeenCalledTimes(1)
    expect(getStorageProviderCatalogAsync).not.toHaveBeenCalled()
    expect(getAttachmentOcrDeploymentSnapshot).not.toHaveBeenCalled()
  })
})
