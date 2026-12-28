import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { getStorageProviderCatalogAsync } from '@open-mercato/shared/lib/storage/storage-host'
import { AttachmentPartitionSettings } from '../../../components/AttachmentPartitionSettings'
import { getAttachmentOcrDeploymentSnapshot } from '../../../lib/ocrHost'
import { isPartitionSettingsLocked } from '../../../lib/partitions'

export default async function AttachmentsConfigurationPage() {
  const partitionsLocked = isPartitionSettingsLocked()
  const s3Enabled = parseBooleanWithDefault(process.env.OM_ENABLE_STORAGE_S3, false)
  const [storageProviders, ocrDeployment, { t }] = await Promise.all([
    partitionsLocked ? [] : getStorageProviderCatalogAsync(process.env),
    partitionsLocked ? null : getAttachmentOcrDeploymentSnapshot(),
    resolveTranslations(),
  ])
  const lockedTitle = t('attachments.partitions.locked.title', 'Partition settings locked')
  const lockedDescription = t(
    'attachments.partitions.locked.description',
    'Attachment partitions are managed by environment defaults while demo or onboarding mode is enabled.',
  )
  const lockedHint = t(
    'attachments.partitions.locked.hint',
    'Update the environment variables below to re-enable in-app configuration.',
  )

  return (
    <Page>
      <PageBody className="space-y-6">
        {partitionsLocked ? (
          <Alert status="warning">
            <AlertTitle>{lockedTitle}</AlertTitle>
            <AlertDescription>
              {lockedDescription}{' '}
              {lockedHint}{' '}
              <code>DEMO_MODE</code> / <code>SELF_SERVICE_ONBOARDING_ENABLED</code>.
            </AlertDescription>
          </Alert>
        ) : null}
        {!partitionsLocked ? (
          <AttachmentPartitionSettings
            s3Enabled={s3Enabled}
            storageProviders={storageProviders}
            ocrDeployment={ocrDeployment}
          />
        ) : null}
      </PageBody>
    </Page>
  )
}
