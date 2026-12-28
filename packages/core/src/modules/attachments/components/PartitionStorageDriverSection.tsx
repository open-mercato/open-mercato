"use client"

import * as React from 'react'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { StorageConfigFieldDescriptor } from '@open-mercato/shared/lib/storage/storage-driver'
import type { StorageProviderCatalogEntry } from '@open-mercato/shared/lib/storage/storage-host'

export type S3CredentialsSource = 'integration' | 'env'

export type PartitionStorageDriverSectionProps = {
  providers: readonly StorageProviderCatalogEntry[]
  selectedDriver: string
  originalDriver?: string
  hasAttachments?: boolean
  configValues: Record<string, unknown>
  s3CredentialsSource: S3CredentialsSource
  onDriverChange: (driverKey: string) => void
  onConfigChange: (key: string, value: unknown) => void
  onS3CredentialsSourceChange: (source: S3CredentialsSource) => void
}

export function getProviderStatusVariant(status: StorageProviderCatalogEntry['status']): StatusBadgeVariant {
  if (status === 'ready') return 'success'
  if (status === 'enterprise_required' || status === 'misconfigured') return 'warning'
  return 'neutral'
}

const S3_BASE_FIELDS: readonly StorageConfigFieldDescriptor[] = [
  { key: 'bucket', labelKey: 'attachments.partitions.form.s3BucketLabel', defaultLabel: 'Bucket', type: 'text', defaultPlaceholder: 'my-company-attachments' },
  { key: 'region', labelKey: 'attachments.partitions.form.s3RegionLabel', defaultLabel: 'Region', type: 'text', defaultPlaceholder: 'us-east-1' },
  { key: 'endpoint', labelKey: 'attachments.partitions.form.s3EndpointLabel', defaultLabel: 'Custom Endpoint', type: 'text', defaultPlaceholder: 'https://fra1.digitaloceanspaces.com', helpKey: 'attachments.partitions.form.s3EndpointHelp', defaultHelp: 'Leave empty for AWS S3. Required for MinIO, DigitalOcean Spaces, etc.' },
  { key: 'forcePathStyle', labelKey: 'attachments.partitions.form.s3ForcePathStyleLabel', defaultLabel: 'Force Path Style (required for MinIO)', type: 'boolean' },
]

export function PartitionStorageDriverSection({
  providers,
  selectedDriver,
  originalDriver,
  hasAttachments,
  configValues,
  s3CredentialsSource,
  onDriverChange,
  onConfigChange,
  onS3CredentialsSourceChange,
}: PartitionStorageDriverSectionProps) {
  const t = useT()
  const selected = providers.find((p) => p.driverKey === selectedDriver || p.id === selectedDriver) ?? null
  const s3Disabled = providers.some((p) => p.driverKey === 's3' && p.status === 'disabled')
  const isSwitchingPopulated = Boolean(originalDriver && originalDriver !== selectedDriver && hasAttachments)

  const readString = (key: string) => (typeof configValues[key] === 'string' ? (configValues[key] as string) : '')
  const readBool = (key: string) => configValues[key] === true

  const statusLabels: Record<StorageProviderCatalogEntry['status'], string> = {
    ready: t('attachments.storageProviders.status.ready', 'Ready'),
    enterprise_required: t('attachments.storageProviders.status.enterpriseRequired', 'Enterprise'),
    misconfigured: t('attachments.storageProviders.status.misconfigured', 'Missing env'),
    disabled: t('attachments.storageProviders.status.disabled', 'Disabled'),
  }

  const activeFields: readonly StorageConfigFieldDescriptor[] =
    selectedDriver === 's3'
      ? [
          ...(s3CredentialsSource === 'env'
            ? [{ key: 'credentialsEnvPrefix', labelKey: 'attachments.partitions.form.s3CredsPrefixLabel', defaultLabel: 'Credentials Env Prefix', type: 'text' as const, defaultPlaceholder: 'OM_INTEGRATION_STORAGE_S3', helpKey: 'attachments.partitions.form.s3CredsPrefixHelp', defaultHelp: 'Reads {PREFIX}_ACCESS_KEY_ID and {PREFIX}_SECRET_ACCESS_KEY from environment variables.' }]
            : []),
          ...S3_BASE_FIELDS,
        ]
      : selected?.driverKey !== 'local'
        ? (selected?.configFields ?? [])
        : []

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="partition-storage-driver">{t('attachments.partitions.form.storageDriverLabel', 'Storage Driver')}</Label>
          {selected ? (
            <div className="flex items-center gap-1.5">
              <StatusBadge variant={selected.edition === 'enterprise' ? 'info' : 'neutral'} appearance="light">
                {selected.edition === 'enterprise'
                  ? t('attachments.storageProviders.edition.enterprise', 'Enterprise')
                  : t('attachments.storageProviders.edition.oss', 'OSS')}
              </StatusBadge>
              <StatusBadge variant={getProviderStatusVariant(selected.status)} dot>
                {statusLabels[selected.status]}
              </StatusBadge>
            </div>
          ) : null}
        </div>
        <select
          id="partition-storage-driver"
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          value={selectedDriver}
          onChange={(event) => onDriverChange(event.target.value)}
        >
          {providers.map((provider) => {
            const label = t(provider.labelKey, provider.defaultLabel)
            const suffix = provider.status === 'ready' ? '' : ` (${statusLabels[provider.status]})`
            return (
              <option key={provider.driverKey} value={provider.driverKey} disabled={provider.status === 'disabled' && provider.driverKey !== selectedDriver}>
                {`${label}${suffix}`}
              </option>
            )
          })}
        </select>
        {s3Disabled && selectedDriver !== 's3' ? (
          <p className="text-xs text-muted-foreground">
            {t('attachments.partitions.form.storageDriverS3DisabledHelp', 'S3 is disabled. Set OM_ENABLE_STORAGE_S3=true and restart to enable S3 partitions.')}
          </p>
        ) : null}
      </div>

      {isSwitchingPopulated ? (
        <Alert status="information">
          <AlertDescription>
            {t('attachments.partitions.form.driverSwitchWarning', 'Existing attachments remain readable through their original storage driver. New uploads use the newly selected driver. Changing an active remote bucket binding requires a new partition.')}
          </AlertDescription>
        </Alert>
      ) : null}

      {selected?.status === 'enterprise_required' ? (
        <Alert status="warning">
          <AlertDescription>
            {t('attachments.partitions.form.enterpriseRequiredNotice', 'This Enterprise storage provider requires OM_ENABLE_ENTERPRISE_MODULES=true. Enable Enterprise modules and restart the app before saving.')}
          </AlertDescription>
        </Alert>
      ) : null}

      {selected?.status === 'disabled' ? (
        <Alert status="warning">
          <AlertDescription>
            {selected.driverKey === 's3'
              ? t('attachments.partitions.errors.s3Disabled', 'This partition uses S3, but S3 is disabled. Set OM_ENABLE_STORAGE_S3=true and restart the app.')
              : t('attachments.partitions.form.unavailableNotice', 'This storage provider is currently disabled or unavailable in the runtime environment.')}
          </AlertDescription>
        </Alert>
      ) : null}

      {selected && selected.missingEnv.length > 0 && selected.status !== 'enterprise_required' && selected.status !== 'disabled' ? (
        <Alert status="warning">
          <AlertDescription>
            <span className="font-medium">{t('attachments.partitions.form.missingEnvTitle', 'Missing required environment variables:')}</span>{' '}
            <code className="font-mono text-xs">{selected.missingEnv.map((env) => env.envVar).join(', ')}</code>
          </AlertDescription>
        </Alert>
      ) : null}

      {selected && selected.driverKey !== 'local' && selected.status !== 'disabled' && (selectedDriver === 's3' || activeFields.length > 0) ? (
        <div className="space-y-3 rounded-md border bg-muted/30 p-3">
          <p className="text-xs font-medium text-muted-foreground">
            {selectedDriver === 's3' ? t('attachments.partitions.form.s3ConfigTitle', 'S3 Configuration') : t(selected.labelKey, selected.defaultLabel)}
          </p>
          {selectedDriver === 's3' ? (
            <div className="space-y-1.5">
              <Label htmlFor="partition-s3-creds-source">{t('attachments.partitions.form.s3CredsSourceLabel', 'Credentials source')}</Label>
              <select
                id="partition-s3-creds-source"
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                value={s3CredentialsSource}
                onChange={(event) => onS3CredentialsSourceChange(event.target.value as S3CredentialsSource)}
              >
                <option value="integration">{t('attachments.partitions.form.s3CredsSourceIntegration', 'Use Integration Marketplace credentials')}</option>
                <option value="env">{t('attachments.partitions.form.s3CredsSourceEnv', 'Use separate env-based credentials')}</option>
              </select>
            </div>
          ) : null}
          {activeFields.map((field) => {
            const fieldId = `partition-provider-${field.key}`
            const label = t(field.labelKey, field.defaultLabel)
            const help = field.helpKey ? t(field.helpKey, field.defaultHelp ?? '') : undefined
            if (field.type === 'boolean') {
              return (
                <SwitchField key={field.key} id={fieldId} checked={readBool(field.key)} onCheckedChange={(checked) => onConfigChange(field.key, checked)} label={label} description={help} />
              )
            }
            if (field.type === 'select' && field.options?.length) {
              return (
                <div key={field.key} className="space-y-1.5">
                  <Label htmlFor={fieldId}>{label}</Label>
                  <select id={fieldId} className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm" value={readString(field.key)} onChange={(event) => onConfigChange(field.key, event.target.value)}>
                    <option value="">{t('attachments.partitions.form.defaultOption', 'Default')}</option>
                    {field.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.labelKey ? t(opt.labelKey, opt.defaultLabel) : opt.defaultLabel}</option>
                    ))}
                  </select>
                  {help ? <p className="text-xs text-muted-foreground">{help}</p> : null}
                </div>
              )
            }
            return (
              <div key={field.key} className="space-y-1.5">
                <Label htmlFor={fieldId}>{label}</Label>
                <Input id={fieldId} value={readString(field.key)} onChange={(event) => onConfigChange(field.key, event.target.value)} placeholder={field.placeholderKey ? t(field.placeholderKey, field.defaultPlaceholder ?? '') : field.defaultPlaceholder} className={field.key.toLowerCase().includes('prefix') ? 'font-mono' : undefined} />
                {help ? <p className="text-xs text-muted-foreground">{help}</p> : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
