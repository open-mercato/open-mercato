export function resolvePublicWidgetModuleId(widget: { key: string; moduleId: string; metadata: { id: string } }): string {
  return widget.key.startsWith('dashboards:') && widget.metadata.id.startsWith('dashboards.analytics.')
    ? 'dashboards'
    : widget.moduleId
}
