import React from 'react';
import type { JSX } from 'react';
import { useSidebarBreadcrumbs } from '@docusaurus/plugin-content-docs/client';
import DocBreadcrumbsStructuredData from '@theme/DocBreadcrumbs/StructuredData';

export default function DocBreadcrumbs(): JSX.Element | null {
  const breadcrumbs = useSidebarBreadcrumbs();
  if (!breadcrumbs || breadcrumbs.length === 0) {
    return null;
  }

  const sectionLabel = breadcrumbs[0]?.label ?? '';

  return (
    <>
      <DocBreadcrumbsStructuredData breadcrumbs={breadcrumbs} />
      {sectionLabel ? <p className="omd-section">{sectionLabel}</p> : null}
    </>
  );
}
