/**
 * QA 2026-12-08 (TC-REPORTS-036): a reader of a shared report holds `reports.view` only. The
 * report page and the list load the dataset (labels, columns), so the dataset routes must not
 * require `reports.author`; visibility still follows each dataset's own required features.
 */
jest.mock('../lib/access', () => ({ resolveReportsRequestAccess: jest.fn() }))
jest.mock('../lib/datasets-registry', () => ({ listVisibleDatasets: jest.fn(), loadDataset: jest.fn() }))
jest.mock('../lib/field-redact', () => ({ redactDatasetFields: jest.fn() }))
jest.mock('../lib/sql/aggregate', () => ({ describeDatasetAggregation: jest.fn() }))

import { metadata as listMetadata } from '../api/datasets/route'
import { metadata as detailMetadata } from '../api/datasets/[id]/route'
import { metadata as valuesMetadata } from '../api/datasets/[id]/values/route'

describe('dataset route guards', () => {
  it.each([
    ['GET /api/reports/datasets', listMetadata],
    ['GET /api/reports/datasets/:id', detailMetadata],
    ['GET /api/reports/datasets/:id/values', valuesMetadata],
  ])('%s needs reports.view, not reports.author', (_route, metadata) => {
    expect(metadata.GET.requireFeatures).toEqual(['reports.view'])
  })
})
