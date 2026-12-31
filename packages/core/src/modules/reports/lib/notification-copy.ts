import type { AlertMeasureInfo } from './alert-condition'

/**
 * Notification copy that must read in the VIEWER's locale. Workers store the
 * finished default-locale text (`reason`, `measure`) for surfaces that only
 * interpolate variables (email, push, other clients) plus the codes it was
 * built from (`reasonCode`, `measureAggregation`, `measureField`,
 * `measureLabelKey`); the in-app renderers rebuild the text from the codes
 * with the viewer's translator. Pure: safe on server and client.
 */

type Translate = (key: string, fallback: string) => string
type TranslateWithParams = (key: string, fallback: string, params?: Record<string, string>) => string

/** Display name of an alert measure: the author's alias, else "aggregation · field label". */
export function alertMeasureDisplayName(measure: AlertMeasureInfo, fieldLabel: string | null, translate: Translate): string {
  if (measure.customAlias || !measure.field || !measure.aggregation) return measure.alias
  return translate('reports.detail.result.measureLabel', '{aggregation} · {field}')
    .replace('{aggregation}', translate(`reports.detail.aggregation.${measure.aggregation}`, measure.aggregation))
    .replace('{field}', fieldLabel ?? measure.field)
}

/**
 * Body variables naming an alert measure: `measure` is the label in the
 * worker's locale; an unnamed measure also carries the codes to rebuild it.
 */
export function alertMeasureVariables(
  measure: AlertMeasureInfo,
  fieldLabelKey: string | null | undefined,
  translate: Translate,
): Record<string, string> {
  const fieldLabel = measure.field && fieldLabelKey ? translate(fieldLabelKey, measure.field) : null
  const label = alertMeasureDisplayName(measure, fieldLabel, translate)
  if (measure.customAlias || !measure.field || !measure.aggregation) return { measure: label }
  return {
    measure: label,
    measureAggregation: measure.aggregation,
    measureField: measure.field,
    ...(fieldLabelKey ? { measureLabelKey: fieldLabelKey } : {}),
  }
}

const FAILURE_NOTIFICATIONS: Record<string, string> = {
  'reports.schedule_failed': 'schedule_failed',
  'reports.snapshot_failed': 'snapshot_failed',
}

/** i18n key of a failure reason code for a `reports.*_failed` notification type. */
export function failureReasonKey(type: 'reports.schedule_failed' | 'reports.snapshot_failed', code: string): string {
  return `reports.notifications.${FAILURE_NOTIFICATIONS[type]}.reasons.${code}`
}

/** Body variables with the code-backed parts translated by `translate`; others are kept as stored. */
export function localizeReportNotificationVariables(
  type: string,
  variables: Record<string, string> | null | undefined,
  translate: Translate,
): Record<string, string> {
  const vars = { ...(variables ?? {}) }
  const failure = FAILURE_NOTIFICATIONS[type]
  if (failure && vars.reasonCode) {
    vars.reason = translate(`reports.notifications.${failure}.reasons.${vars.reasonCode}`, vars.reason ?? vars.reasonCode)
  }
  if (type === 'reports.alert_triggered' && vars.measureAggregation && vars.measureField && vars.measureLabelKey) {
    vars.measure = alertMeasureDisplayName(
      { alias: vars.measure ?? vars.measureField, aggregation: vars.measureAggregation, field: vars.measureField },
      translate(vars.measureLabelKey, vars.measureField),
      translate,
    )
  }
  return vars
}

/**
 * Body of a reports notification in the viewer's locale: the body template
 * rendered with the localized variables. Falls back to the already resolved
 * body when the notification carries no body key.
 */
export function localizeReportNotificationBody(
  notification: { type: string; body?: string | null; bodyKey?: string | null; bodyVariables?: Record<string, string> | null },
  translate: TranslateWithParams,
): string | null {
  if (!notification.bodyKey) return notification.body ?? null
  const plain: Translate = (key, fallback) => translate(key, fallback)
  const vars = localizeReportNotificationVariables(notification.type, notification.bodyVariables, plain)
  return translate(notification.bodyKey, notification.body ?? notification.bodyKey, vars)
}
