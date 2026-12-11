"use client"

import * as React from 'react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export type AttachmentOcrDeploymentSnapshot = {
  mode: 'default' | 'explicit' | 'off'
  status: 'ready' | 'disabled' | 'unavailable'
  providerId: string | null
  label: string | null
  packageName: string | null
  packageVersion: string | null
  processingLocation: 'on-host' | 'external' | null
  acceptsPartitionModelOverride: boolean
  reasonCode:
    | 'disabled_by_operator'
    | 'missing_openai_key'
    | 'edition_unavailable'
    | 'not_registered'
    | 'invalid_selection'
    | 'invalid_settings'
    | 'unavailable'
    | 'load_failed'
    | null
}

export type AttachmentOcrDisclosureProps = {
  snapshot?: AttachmentOcrDeploymentSnapshot | null
}

export function AttachmentOcrDisclosure({ snapshot }: AttachmentOcrDisclosureProps) {
  const t = useT()

  if (!snapshot) return null

  const providerName = snapshot.label || snapshot.providerId || t('attachments.partitions.ocrDisclosure.unknownProvider', 'Configured OCR provider')

  if (snapshot.status === 'disabled') {
    return (
      <Alert status="warning" data-testid="ocr-deployment-disclosure" data-ocr-status="disabled">
        <AlertTitle>
          {t('attachments.partitions.ocrDisclosure.disabledTitle', 'Document OCR is disabled by deployment')}
        </AlertTitle>
        <AlertDescription>
          {t(
            'attachments.partitions.ocrDisclosure.disabledDescription',
            'The deployment operator set OM_DOCUMENT_OCR_PROVIDER=off. Saving this partition keeps your setting, while built-in native text extraction continues for supported files.',
          )}
        </AlertDescription>
      </Alert>
    )
  }

  if (snapshot.status === 'unavailable') {
    const reasonKey = snapshot.reasonCode ?? 'unavailable'
    const reasonMap: Record<string, string> = {
      missing_openai_key: t(
        'attachments.partitions.ocrDisclosure.reason.missing_openai_key',
        'OPENAI_API_KEY is not configured in this deployment. OCR will not run until credentials or another provider are configured.',
      ),
      edition_unavailable: t(
        'attachments.partitions.ocrDisclosure.reason.edition_unavailable',
        'This OCR provider requires an Open Mercato Enterprise license and OM_ENABLE_ENTERPRISE_MODULES=true. Saving is allowed, but page OCR will not run until Enterprise is enabled.',
      ),
      not_registered: t(
        'attachments.partitions.ocrDisclosure.reason.not_registered',
        'The selected OCR provider is not registered in this deployment. Saving is allowed, but page OCR will not run until fixed.',
      ),
      invalid_selection: t(
        'attachments.partitions.ocrDisclosure.reason.invalid_selection',
        'OM_DOCUMENT_OCR_PROVIDER has an invalid value. Check deployment configuration.',
      ),
      invalid_settings: t(
        'attachments.partitions.ocrDisclosure.reason.invalid_settings',
        'The selected OCR provider is missing required deployment settings or credentials.',
      ),
      load_failed: t(
        'attachments.partitions.ocrDisclosure.reason.load_failed',
        'The configured OCR provider failed to load in this deployment.',
      ),
      unavailable: t(
        'attachments.partitions.ocrDisclosure.reason.unavailable',
        'The configured OCR provider is currently unavailable in this deployment.',
      ),
    }

    return (
      <Alert status="warning" data-testid="ocr-deployment-disclosure" data-ocr-status="unavailable">
        <AlertTitle>
          {t('attachments.partitions.ocrDisclosure.unavailableTitle', 'OCR provider unavailable')}
        </AlertTitle>
        <AlertDescription>
          {reasonMap[reasonKey] ?? reasonMap.unavailable}
        </AlertDescription>
      </Alert>
    )
  }

  if (snapshot.processingLocation === 'on-host') {
    return (
      <Alert status="information" data-testid="ocr-deployment-disclosure" data-ocr-status="on-host">
        <AlertTitle>
          {t('attachments.partitions.ocrDisclosure.onHostTitle', 'On-host OCR processing ({{provider}})', {
            provider: providerName,
          })}
        </AlertTitle>
        <AlertDescription>
          {t(
            'attachments.partitions.ocrDisclosure.onHostDescription',
            'Eligible scanned pages are processed locally on this deployment without sending page images to an external OCR service. Provider model settings are managed by the deployment operator.',
          )}
        </AlertDescription>
      </Alert>
    )
  }

  return (
    <Alert status="information" data-testid="ocr-deployment-disclosure" data-ocr-status="external">
      <AlertTitle>
        {t('attachments.partitions.ocrDisclosure.externalTitle', 'External OCR processing ({{provider}})', {
          provider: providerName,
        })}
      </AlertTitle>
      <AlertDescription>
        {snapshot.acceptsPartitionModelOverride
          ? t(
              'attachments.partitions.ocrDisclosure.externalDescription',
              'Eligible page images may be sent to an external OCR service configured by this deployment.',
            )
          : t(
              'attachments.partitions.ocrDisclosure.externalManagedModelDescription',
              'Eligible page images may be sent to an external OCR service configured by this deployment. Provider model settings are managed by the deployment operator.',
            )}
      </AlertDescription>
    </Alert>
  )
}
