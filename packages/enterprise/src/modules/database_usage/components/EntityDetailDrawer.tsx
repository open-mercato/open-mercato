"use client"

import * as React from 'react'
import Link from 'next/link'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Drawer,
  DrawerBody,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@open-mercato/ui/primitives/drawer'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import {
  formatBytesDecimal,
  formatEstimatedRowsDecimal,
  formatSnapshotTimestamp,
  toTranslateParams,
} from './formatters'
import type { DatabaseUsageEntityDetailDto, DatabaseUsageRetentionStatus } from './types'

export interface EntityDetailDrawerProps {
  entityId: string | null
  triggerRef: React.RefObject<HTMLElement | null>
  onClose: () => void
}

function retentionBadgeVariant(status: DatabaseUsageRetentionStatus): 'default' | 'secondary' | 'outline' | 'destructive' {
  if (status === 'active') return 'default'
  if (status === 'disabled') return 'secondary'
  if (status === 'unavailable') return 'destructive'
  return 'outline'
}

export function EntityDetailDrawer({ entityId, triggerRef, onClose }: EntityDetailDrawerProps) {
  const t = useT()
  const locale = useLocale()
  const [detail, setDetail] = React.useState<DatabaseUsageEntityDetailDto | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!entityId) {
      setDetail(null)
      setError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    apiCall<DatabaseUsageEntityDetailDto>(
      `/api/database_usage/entities/${encodeURIComponent(entityId)}`,
    )
      .then((res) => {
        if (cancelled) return
        if (!res.ok || !res.result) {
          setDetail(null)
          setError(t('database_usage.detail.loadError', 'Unable to load entity storage details. The snapshot may have refreshed.'))
          return
        }
        setDetail(res.result)
      })
      .catch(() => {
        if (!cancelled) {
          setDetail(null)
          setError(t('database_usage.detail.loadError', 'Unable to load entity storage details.'))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [entityId, t])

  const open = Boolean(entityId)
  const wasOpenRef = React.useRef(false)
  const lastEntityIdRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (entityId) lastEntityIdRef.current = entityId
    if (wasOpenRef.current && !open) {
      const targetId = lastEntityIdRef.current
      const raf1 = requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const trigger =
            (triggerRef.current?.isConnected ? triggerRef.current : null)
            ?? (targetId
              ? document.querySelector<HTMLElement>(`[data-entity-row-trigger="${CSS.escape(targetId)}"]`)
              : null)
          trigger?.focus()
        })
      })
      wasOpenRef.current = false
      return () => cancelAnimationFrame(raf1)
    }
    wasOpenRef.current = open
    return undefined
  }, [entityId, open, triggerRef])

  return (
    <Drawer open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onClose() }}>
      <DrawerContent side="right" onCloseAutoFocus={(event) => event.preventDefault()}>
        <DrawerHeader>
          <DrawerTitle>
            {detail?.entity.displayLabel ?? t('database_usage.detail.title', 'Entity footprint')}
          </DrawerTitle>
          <DrawerDescription>
            {detail
              ? `${detail.entity.moduleLabel} · ${detail.entity.qualifiedName}`
              : t('database_usage.detail.subtitle', 'Allocated PostgreSQL storage and retention guidance')}
          </DrawerDescription>
        </DrawerHeader>

        <DrawerBody className="flex flex-col gap-5">
          {loading ? (
            <LoadingMessage label={t('database_usage.detail.loading', 'Loading entity details...')} />
          ) : error ? (
            <ErrorMessage label={error} />
          ) : detail ? (
            <>
              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  {t('database_usage.detail.storageHeading', 'Storage breakdown')}
                </h3>
                <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-card p-3 text-sm">
                  <div>
                    <dt className="text-xs text-muted-foreground">
                      {t('database_usage.detail.totalBytes', 'Total allocated')}
                    </dt>
                    <dd className="font-semibold tabular-nums">
                      {formatBytesDecimal(detail.entity.totalBytes, locale)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">
                      {t('database_usage.detail.estimatedRows', 'Estimated live records')}
                    </dt>
                    <dd className="font-semibold tabular-nums">
                      {formatEstimatedRowsDecimal(detail.entity.estimatedRows, locale)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">
                      {t('database_usage.detail.tableBytes', 'Table & TOAST bytes')}
                    </dt>
                    <dd className="tabular-nums">{formatBytesDecimal(detail.entity.tableBytes, locale)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">
                      {t('database_usage.detail.indexBytes', 'Index bytes')}
                    </dt>
                    <dd className="tabular-nums">{formatBytesDecimal(detail.entity.indexBytes, locale)}</dd>
                  </div>
                </dl>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="outline">
                    {t(
                      `database_usage.estimateQuality.${detail.entity.estimateQuality}`,
                      detail.entity.estimateQuality,
                    )}
                  </Badge>
                  {detail.entity.isPartitioned ? (
                    <Badge variant="secondary">
                      {t('database_usage.detail.partitions', '{count} physical partition(s)', {
                        count: detail.entity.partitionCount,
                      })}
                    </Badge>
                  ) : null}
                  <span>
                    {t('database_usage.detail.snapshotAt', 'Snapshot: {timestamp}', {
                      timestamp: formatSnapshotTimestamp(detail.collectedAt, locale),
                    })}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {t(
                    'database_usage.detail.vacuumNote',
                    'Allocated bytes reflect disk space held by PostgreSQL; rows removed by rotation or deletion may be reused internally without shrinking allocated bytes immediately. A zero estimate does not prove an empty table.',
                  )}
                </p>
              </section>

              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  {t('database_usage.detail.ownershipHeading', 'Ownership & catalog identity')}
                </h3>
                <dl className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3 text-xs">
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">
                      {t('database_usage.detail.canonicalId', 'Canonical entity')}
                    </dt>
                    <dd className="font-mono text-foreground">{detail.entity.entityName}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">
                      {t('database_usage.detail.relation', 'Relation')}
                    </dt>
                    <dd className="font-mono text-foreground">{detail.entity.qualifiedName}</dd>
                  </div>
                  {detail.entity.ownerClaims.length > 1 ? (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">
                        {t('database_usage.detail.ownerClaims', 'Claimed by modules')}
                      </dt>
                      <dd className="text-foreground">{detail.entity.ownerClaims.join(', ')}</dd>
                    </div>
                  ) : null}
                  {detail.entity.aliases.length > 0 ? (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">
                        {t('database_usage.detail.aliases', 'Shared aliases')}
                      </dt>
                      <dd className="text-foreground">{detail.entity.aliases.join(', ')}</dd>
                    </div>
                  ) : null}
                </dl>
              </section>

              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('database_usage.retention.heading', 'Retention & cleanup policy')}
                  </h3>
                  <Badge variant={retentionBadgeVariant(detail.retention.status)}>
                    {t(
                      `database_usage.retention.status.${detail.retention.status}`,
                      detail.retention.status,
                    )}
                  </Badge>
                </div>
                <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3 text-xs">
                  <p className="text-foreground">
                    {t(
                      detail.retention.summaryKey,
                      detail.retention.summaryKey,
                      toTranslateParams(detail.retention.summaryParams),
                    )}
                  </p>
                  <div className="text-muted-foreground">
                    {t('database_usage.retention.sourceLabel', 'Source:')}{' '}
                    {t(detail.retention.policySourceKey, detail.retention.policySourceKey)}
                  </div>
                  {detail.retention.effectiveRules && detail.retention.effectiveRules.length > 0 ? (
                    <dl className="mt-1 grid grid-cols-1 gap-1 border-t border-border pt-2">
                      {detail.retention.effectiveRules.map((rule) => (
                        <div key={rule.labelKey} className="flex justify-between gap-2">
                          <dt className="text-muted-foreground">{t(rule.labelKey, rule.labelKey)}</dt>
                          <dd className="font-medium text-foreground">
                            {t(rule.valueKey, rule.valueKey, toTranslateParams(rule.valueParams))}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                  {detail.retention.guidanceKeys.length > 0 ? (
                    <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
                      {detail.retention.guidanceKeys.map((key) => (
                        <li key={key}>{t(key, key)}</li>
                      ))}
                    </ul>
                  ) : null}
                  {detail.retention.operatorRoute ? (
                    <div className="pt-1">
                      <Link
                        href={detail.retention.operatorRoute}
                        className="text-xs font-medium text-primary underline underline-offset-2"
                      >
                        {t('database_usage.retention.openOperatorTool', 'Open owning module screen')}
                      </Link>
                    </div>
                  ) : null}
                </div>
              </section>
            </>
          ) : null}
        </DrawerBody>

        <DrawerFooter>
          <DrawerClose asChild>
            <Button variant="outline">{t('database_usage.detail.close', 'Close')}</Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
