'use client'

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import { SearchX } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { multipartBody, multipartFields } from '@open-mercato/core/modules/api_docs/lib/multipart'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'

const METHOD_STYLES: Record<string, string> = {
  GET: 'bg-status-success-bg text-status-success-text border border-status-success-border',
  POST: 'bg-status-info-bg text-status-info-text border border-status-info-border',
  PUT: 'bg-status-warning-bg text-status-warning-text border border-status-warning-border',
  PATCH: 'bg-brand-violet/10 text-brand-violet border border-brand-violet/30',
  DELETE: 'bg-status-error-bg text-status-error-text border border-status-error-border',
}

const PREFERRED_MEDIA_TYPES = [
  'application/json',
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'text/plain',
]

type ExplorerOperation = {
  id: string
  path: string
  method: string
  tag: string
  summary?: string
  description?: string
  operation: any
}

type ServerOption = { url: string; description?: string }

type ApiDocsExplorerProps = {
  title: string
  version: string
  description?: string
  operations: ExplorerOperation[]
  tagOrder: string[]
  servers: ServerOption[]
  docsUrl: string
  jsonSpecUrl: string
  markdownSpecUrl: string
}

type ContentVariant = {
  mediaType: string
  entry: any
}

type TestResponse = {
  status: number
  durationMs: number
  ok: boolean
  body: string
  parsed?: unknown
}

function pickContentVariant(content?: Record<string, any>): ContentVariant | null {
  if (!content) return null
  const entries = Object.entries(content)
  if (!entries.length) return null
  for (const mediaType of PREFERRED_MEDIA_TYPES) {
    const match = entries.find(([candidate]) => candidate === mediaType)
    if (match) {
      return { mediaType: match[0], entry: match[1] }
    }
  }
  const [mediaType, entry] = entries[0]
  return { mediaType, entry }
}

function buildExampleFromSchema(schema: any): unknown {
  if (!schema || typeof schema !== 'object') return undefined
  if (schema.example !== undefined) return schema.example
  if (schema.default !== undefined) return schema.default
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0]

  if (Array.isArray(schema.oneOf) && schema.oneOf.length) return buildExampleFromSchema(schema.oneOf[0])
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) return buildExampleFromSchema(schema.anyOf[0])
  if (Array.isArray(schema.allOf) && schema.allOf.length) {
    return Object.assign({}, ...schema.allOf.map((part: any) => buildExampleFromSchema(part) ?? {}))
  }

  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type

  if (schema.properties || type === 'object' || (!type && schema.required)) {
    const properties = schema.properties ?? {}
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(properties)) {
      const value = buildExampleFromSchema(properties[key])
      if (value !== undefined) {
        result[key] = value
      }
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      const value = buildExampleFromSchema(schema.additionalProperties)
      if (value !== undefined) {
        result['additionalProperty'] = value
      }
    }
    return Object.keys(result).length ? result : {}
  }

  if (type === 'array') {
    const itemSchema = schema.items ?? (Array.isArray(schema.prefixItems) ? schema.prefixItems[0] : undefined)
    const value = buildExampleFromSchema(itemSchema)
    return value === undefined ? [] : [value]
  }

  if (type === 'number' || type === 'integer') return 1
  if (type === 'boolean') return true
  if (schema.format === 'date-time') return new Date('2025-01-01T00:00:00.000Z').toISOString()
  if (schema.format === 'uuid') return '00000000-0000-4000-8000-000000000000'
  if (schema.format === 'email') return 'user@example.com'
  if (schema.format === 'uri' || schema.format === 'url') return 'https://example.com/resource'

  return 'string'
}

function stringifyExample(mediaType: string, example: unknown): string {
  if (example === undefined || example === null) return ''
  if (mediaType === 'application/json') {
    try {
      return JSON.stringify(example, null, 2)
    } catch {
      return ''
    }
  }
  if (mediaType === 'application/x-www-form-urlencoded') {
    if (typeof example !== 'object') return ''
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(example as Record<string, unknown>)) {
      if (value === undefined) continue
      params.append(key, value === null ? '' : String(value))
    }
    return params.toString()
  }
  if (typeof example === 'string') return example
  try {
    return JSON.stringify(example, null, 2)
  } catch {
    return ''
  }
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return ''
  }
}

function applyPathParams(path: string, params: Record<string, string>): string {
  return path.replace(/\{([^}]+)\}/g, (_, key: string) => {
    const value = params[key] ?? ''
    return value ? encodeURIComponent(value) : `{${key}}`
  })
}

type Category = {
  tag: string
  operations: ExplorerOperation[]
}

const PLACEHOLDER_BASE_URL = 'https://api.your-service.com'
const CATEGORY_PAGE_SIZE = 20

type RequestPreview = {
  method: string
  url: string
  headers: Array<[string, string]>
  body?: string | FormData
  jsonBody?: unknown
  mediaType?: string
  usesPlaceholderBase: boolean
  missingPathParam?: string
  bodyParseError?: string
  baseError?: string
}

type CodeSnippet = {
  id: string
  label: string
  language: string
  code: string
}

function escapeSingleQuotes(value: string): string {
  return value.replace(/'/g, `'\\''`)
}

function escapeSingleQuotesForJs(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

function escapeBackticks(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/`/g, '\\`')
}

function toPythonLiteral(value: unknown, indent = 0): string {
  const padding = '  '.repeat(indent)
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string') {
    return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  }
  if (Array.isArray(value)) {
    if (!value.length) return '[]'
    const entries = value
      .map((item) => `${'  '.repeat(indent + 1)}${toPythonLiteral(item, indent + 1)}`)
      .join(',\n')
    return `[\n${entries},\n${padding}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (!entries.length) return '{}'
    const lines = entries.map(
      ([key, entry]) =>
        `${'  '.repeat(indent + 1)}'${key.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}': ${toPythonLiteral(entry, indent + 1)}`
    )
    return `{\n${lines.join(',\n')},\n${padding}}`
  }
  return 'None'
}

export default function ApiDocsExplorer(props: ApiDocsExplorerProps) {
  const { title, version, description, operations, tagOrder, servers, docsUrl, jsonSpecUrl, markdownSpecUrl } = props

  const methodOptions = useMemo(
    () => Array.from(new Set(operations.map((operation) => operation.method))).sort((a, b) => a.localeCompare(b)),
    [operations]
  )

  const operationsById = useMemo(() => {
    const map = new Map<string, ExplorerOperation>()
    for (const operation of operations) {
      map.set(operation.id, operation)
    }
    return map
  }, [operations])

  const [searchTerm, setSearchTerm] = useState('')
  const [methodFilter, setMethodFilter] = useState<string[]>(methodOptions)
  const [selectedId, setSelectedId] = useState<string>(operations[0]?.id ?? '')
  const [isNavOpen, setIsNavOpen] = useState(false)
  const [isTesterOpen, setIsTesterOpen] = useState(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({})
  const [baseUrl, setBaseUrl] = useState<string>(servers[0]?.url ?? '')
  const [apiKey, setApiKey] = useState<string>('')

  useEffect(() => {
    setMethodFilter(methodOptions)
  }, [methodOptions])

  useEffect(() => {
    if (servers.length === 0) return
    setBaseUrl((prev) => {
      if (!prev) return servers[0].url
      return prev
    })
  }, [servers])

  const filteredOperations = useMemo(() => {
    const lowered = searchTerm.trim().toLowerCase()
    return operations.filter((operation) => {
      if (!methodFilter.includes(operation.method)) return false
      if (!lowered) return true
      return (
        operation.path.toLowerCase().includes(lowered) ||
        (operation.summary && operation.summary.toLowerCase().includes(lowered)) ||
        (operation.description && operation.description.toLowerCase().includes(lowered))
      )
    })
  }, [operations, methodFilter, searchTerm])

  const categories = useMemo(() => {
    const grouped = new Map<string, ExplorerOperation[]>()
    for (const operation of filteredOperations) {
      const list = grouped.get(operation.tag) ?? []
      list.push(operation)
      grouped.set(operation.tag, list)
    }
    const ordered: Category[] = []
    for (const tag of tagOrder) {
      const list = grouped.get(tag)
      if (list && list.length) {
        ordered.push({ tag, operations: list })
        grouped.delete(tag)
      }
    }
    const remaining = Array.from(grouped.entries()).sort(([a], [b]) => a.localeCompare(b))
    for (const [tag, ops] of remaining) {
      ordered.push({ tag, operations: ops })
    }
    return ordered
  }, [filteredOperations, tagOrder])

  useEffect(() => {
    setExpanded((prev) => {
      const next: Record<string, boolean> = {}
      for (const category of categories) {
        next[category.tag] = prev[category.tag] ?? true
      }
      return next
    })
    setVisibleCounts((prev) => {
      const next: Record<string, number> = {}
      for (const category of categories) {
        const total = category.operations.length
        const previous = prev[category.tag] ?? CATEGORY_PAGE_SIZE
        next[category.tag] = Math.min(total, previous)
      }
      return next
    })
  }, [categories])

  useEffect(() => {
    if (!selectedId && filteredOperations.length) {
      setSelectedId(filteredOperations[0].id)
      return
    }
    if (selectedId && filteredOperations.some((operation) => operation.id === selectedId)) return
    if (filteredOperations.length) {
      setSelectedId(filteredOperations[0].id)
    }
  }, [filteredOperations, selectedId])

  const selectedOperation =
    (selectedId ? operationsById.get(selectedId) : undefined) ?? filteredOperations[0] ?? operations[0] ?? null

  const shouldOpenTesterOverlay = () => {
    if (typeof window === 'undefined') return false
    return window.innerWidth < 1280
  }

  const handleSelectOperation = (operationId: string) => {
    setSelectedId(operationId)
    const targetCategory = categories.find((category) =>
      category.operations.some((operation) => operation.id === operationId)
    )
    if (targetCategory) {
      const index = targetCategory.operations.findIndex((operation) => operation.id === operationId)
      if (index >= 0) {
        setVisibleCounts((prev) => {
          const currentVisible = prev[targetCategory.tag] ?? CATEGORY_PAGE_SIZE
          if (index < currentVisible) return prev
          return { ...prev, [targetCategory.tag]: index + 1 }
        })
      }
    }
    requestAnimationFrame(() => {
      const element = document.getElementById(`operation-${operationId}`)
      if (element) element.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'nearest' })
    })
    if (shouldOpenTesterOverlay()) setIsTesterOpen(true)
    setIsNavOpen(false)
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b bg-card">
        <div className="mx-auto flex w-full max-w-screen-2xl flex-col gap-4 px-6 py-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-4">
            <button
              type="button"
              className="inline-flex h-10 w-10 items-center justify-center rounded-md border border-border text-sm font-medium text-muted-foreground hover:border-foreground hover:text-foreground lg:hidden"
              onClick={() => setIsNavOpen(true)}
            >
              <span className="sr-only">Open navigation</span>
              ☰
            </button>
            <Link href="/" className="flex items-center gap-3">
              <Image src="/open-mercato.svg" alt="Open Mercato" width={36} height={36} />
              <div>
                <div className="text-base font-semibold leading-tight">{title}</div>
                <div className="text-xs text-muted-foreground">Version {version}</div>
              </div>
            </Link>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <nav className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
              <Link href="/" className="hover:text-foreground hover:underline">
                Home
              </Link>
              <span>/</span>
              <span>Docs</span>
              <span>/</span>
              <span className="font-medium text-foreground">API Explorer</span>
            </nav>
            <button
              type="button"
              className="inline-flex h-10 items-center justify-center rounded-md border border-border px-3 text-sm font-medium text-muted-foreground hover:border-foreground hover:text-foreground xl:hidden"
              onClick={() => setIsTesterOpen(true)}
            >
              Try Endpoint
            </button>
            <Link
              href={jsonSpecUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-10 items-center justify-center rounded-md border border-border px-3 text-sm font-medium text-muted-foreground hover:border-foreground hover:text-foreground"
            >
              OpenAPI JSON
            </Link>
            <Link
              href={markdownSpecUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-10 items-center justify-center rounded-md border border-border px-3 text-sm font-medium text-muted-foreground hover:border-foreground hover:text-foreground"
            >
              Markdown Docs
            </Link>
            <Link
              href={docsUrl}
              target="_blank"
              rel="noreferrer"
              className="hidden rounded-md border border-primary/30 px-4 py-2 text-sm font-medium text-primary hover:bg-primary/10 sm:inline-flex"
            >
              View full docs
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-screen-2xl flex-1 flex-col px-6 py-8 lg:flex-row lg:gap-6">
        <aside className="hidden w-64 shrink-0 lg:block">
          <div className="sticky top-20 max-h-[calc(100vh-6rem)] overflow-y-auto rounded-lg border bg-card p-4">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">API Categories</h2>
            <nav className="mt-4 space-y-4 text-sm">
              {categories.map((category) => {
                const isExpanded = expanded[category.tag] ?? true
                return (
                  <div key={category.tag} className="space-y-2">
                    <button
                      type="button"
                      className="flex w-full items-center justify-between rounded-md bg-muted px-3 py-2 text-left font-medium text-foreground hover:bg-muted/50"
                      onClick={() =>
                        setExpanded((prev) => ({
                          ...prev,
                          [category.tag]: !isExpanded,
                        }))
                      }
                    >
                      <span>{category.tag}</span>
                      <span className="text-xs text-muted-foreground">{isExpanded ? '−' : '+'}</span>
                    </button>
                    {isExpanded ? (
                      <ul className="space-y-1 pl-2">
                        {category.operations.map((operation) => (
                          <li key={operation.id}>
                            <button
                              type="button"
                              className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition ${
                                selectedOperation?.id === operation.id
                                  ? 'bg-primary/10 text-primary'
                                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                              }`}
                              onClick={() => handleSelectOperation(operation.id)}
                            >
                              <span
                                className={`inline-flex min-w-[3rem] justify-center rounded border px-2 py-0.5 text-overline font-semibold uppercase ${
                                  METHOD_STYLES[operation.method] ?? 'border border-border bg-muted text-foreground'
                                }`}
                              >
                                {operation.method}
                              </span>
                              <span className="truncate text-xs">{operation.path}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                )
              })}
            </nav>
          </div>
        </aside>

        <section className="flex-1 space-y-6">
          <div className="rounded-lg border bg-card p-5 shadow-sm">
            <div className="space-y-3">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h1 className="text-2xl font-semibold">OpenAPI Explorer</h1>
                  {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
                </div>
                <div className="text-xs text-muted-foreground">
                  {servers[0]?.url ? <span>Default server: {servers[0].url}</span> : <span>Server URL not configured.</span>}
                </div>
              </div>
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex flex-1 items-center gap-3">
                  <Input
                    type="search"
                    value={searchTerm}
                    onChange={(event) => setSearchTerm(event.target.value)}
                    placeholder="Search endpoints by path or summary"
                    className="flex-1"
                  />
                </div>
                <div className="flex flex-wrap gap-2 text-xs">
                  {methodOptions.map((method) => {
                    const isActive = methodFilter.includes(method)
                    return (
                      <button
                        key={method}
                        type="button"
                        className={`rounded-md border px-3 py-1 font-semibold uppercase transition ${
                          isActive
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'border-border text-muted-foreground hover:border-foreground hover:text-foreground'
                        }`}
                        onClick={() => {
                          setMethodFilter((prev) => {
                            if (prev.includes(method)) {
                              const next = prev.filter((entry) => entry !== method)
                              return next.length ? next : prev
                            }
                            return [...prev, method]
                          })
                        }}
                      >
                        {method}
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>
          </div>

          <div className="space-y-8">
            {categories.map((category) => {
              const totalCount = category.operations.length
              const visibleCount = Math.min(
                totalCount,
                visibleCounts[category.tag] ?? CATEGORY_PAGE_SIZE
              )
              const visibleOperations = category.operations.slice(0, visibleCount)
              const hiddenCount = totalCount - visibleCount
              return (
              <div key={category.tag} className="space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-lg font-semibold">{category.tag}</h2>
                  <div className="text-xs text-muted-foreground">
                    Showing {visibleCount} of {totalCount} endpoints
                  </div>
                </div>
                <div className="space-y-6">
                  {visibleOperations.map((operation) => {
                    const methodClass = METHOD_STYLES[operation.method] ?? 'border border-border bg-muted text-foreground'
                    const operationId = `operation-${operation.id}`
                    const contentVariant = pickContentVariant(operation.operation?.requestBody?.content)
                    const contentExample =
                      contentVariant?.entry?.example ??
                      contentVariant?.entry?.examples?.default?.value ??
                      buildExampleFromSchema(contentVariant?.entry?.schema)
                    const requestSnippet =
                      contentVariant && contentExample
                        ? stringifyExample(contentVariant.mediaType, contentExample)
                        : undefined

                    return (
                      <article
                        key={operation.id}
                        id={operationId}
                        className={`rounded-lg border bg-card shadow-sm transition ${
                          selectedOperation?.id === operation.id ? 'ring-2 ring-primary/40' : ''
                        }`}
                      >
                        <div className="flex flex-col gap-4 border-b bg-muted/50 px-5 py-4 md:flex-row md:items-center md:justify-between">
                          <div className="flex items-center gap-3">
                            <span className={`rounded px-3 py-1 text-xs font-semibold uppercase ${methodClass}`}>
                              {operation.method}
                            </span>
                            <code className="text-sm text-foreground">{operation.path}</code>
                          </div>
                          <div className="flex items-center gap-2 text-overline text-muted-foreground">
                            {operation.operation?.['x-require-auth'] ? (
                              <span className="rounded bg-status-warning-bg px-2 py-0.5 text-status-warning-text">Auth required</span>
                            ) : null}
                            {Array.isArray(operation.operation?.['x-require-features'])
                              ? operation.operation['x-require-features'].map((feature: string) => (
                                  <span key={feature} className="rounded bg-status-info-bg px-2 py-0.5 text-status-info-text">
                                    {feature}
                                  </span>
                                ))
                              : null}
                          </div>
                        </div>
                        <div className="space-y-5 p-5">
                          <div className="space-y-2">
                            {operation.summary ? <h3 className="text-lg font-semibold">{operation.summary}</h3> : null}
                            {operation.description ? (
                              <p className="text-sm text-muted-foreground whitespace-pre-line">
                                {operation.description}
                              </p>
                            ) : null}
                          </div>

                          {Array.isArray(operation.operation?.parameters) &&
                          operation.operation.parameters.length ? (
                            <section className="space-y-3">
                              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                Parameters
                              </h4>
                              <div className="overflow-hidden rounded-lg border">
                                <table className="min-w-full divide-y divide-border text-left text-xs">
                                  <thead className="bg-muted/50 text-overline uppercase tracking-wide text-muted-foreground">
                                    <tr>
                                      <th className="px-3 py-2 font-medium">Name</th>
                                      <th className="px-3 py-2 font-medium">In</th>
                                      <th className="px-3 py-2 font-medium">Required</th>
                                      <th className="px-3 py-2 font-medium">Schema</th>
                                      <th className="px-3 py-2 font-medium">Description</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-border text-xs">
                                    {operation.operation.parameters.map((parameter: any) => (
                                      <tr key={`${parameter.in}-${parameter.name}`}>
                                        <td className="px-3 py-2 font-medium text-foreground">{parameter.name}</td>
                                        <td className="px-3 py-2 text-muted-foreground">{parameter.in}</td>
                                        <td className="px-3 py-2 text-muted-foreground">
                                          {parameter.required ? 'Yes' : 'No'}
                                        </td>
                                        <td className="px-3 py-2 text-muted-foreground">
                                          {parameter.schema?.type ?? 'any'}
                                        </td>
                                        <td className="px-3 py-2 text-muted-foreground">
                                          {parameter.description ?? '—'}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </section>
                          ) : null}

                          {contentVariant ? (
                            <section className="space-y-3">
                              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                Request body ({contentVariant.mediaType})
                              </h4>
                              {requestSnippet ? (
                                <pre className="max-h-80 overflow-auto rounded-lg bg-muted px-4 py-3 text-xs leading-relaxed">
                                  {requestSnippet}
                                </pre>
                              ) : (
                                <p className="text-xs text-muted-foreground">
                                  No example available for this content type.
                                </p>
                              )}
                            </section>
                          ) : null}

                          {operation.operation?.responses ? (
                            <section className="space-y-3">
                              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                Responses
                              </h4>
                              <div className="space-y-3">
                                {Object.entries(operation.operation.responses).map(([status, response]: [string, any]) => {
                                  if (response?.['x-autoGenerated']) return null
                                  const responseVariant = pickContentVariant(response?.content)
                                  const responseExample =
                                    responseVariant?.entry?.example ??
                                    responseVariant?.entry?.examples?.default?.value ??
                                    buildExampleFromSchema(responseVariant?.entry?.schema)
                                  const responseSnippet =
                                    responseVariant && responseExample
                                      ? stringifyExample(responseVariant.mediaType, responseExample)
                                      : undefined

                                  return (
                                    <div key={status} className="rounded-lg border">
                                      <div className="flex items-center justify-between border-b bg-muted/50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                        <span>{status}</span>
                                        <span className="text-muted-foreground">
                                          {response?.description ?? 'Response'}
                                        </span>
                                      </div>
                                      {responseVariant ? (
                                        <div className="border-b bg-muted/50 px-4 py-2 text-overline text-muted-foreground">
                                          Content-Type: {responseVariant.mediaType}
                                        </div>
                                      ) : null}
                                      {responseSnippet ? (
                                        <pre className="max-h-80 overflow-auto bg-muted px-4 py-3 text-xs leading-relaxed">
                                          {responseSnippet}
                                        </pre>
                                      ) : (
                                        <p className="px-4 py-3 text-xs text-muted-foreground">
                                          {responseVariant ? 'No example available for this content type.' : 'No response body.'}
                                        </p>
                                      )}
                                    </div>
                                  )
                                })}
                              </div>
                            </section>
                          ) : null}

                          {Array.isArray(operation.operation?.['x-codeSamples']) &&
                          operation.operation['x-codeSamples'].length ? (
                            <section className="space-y-3">
                              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                                Example
                              </h4>
                              <pre className="overflow-auto rounded-lg bg-muted px-4 py-3 text-xs leading-relaxed">
                                {operation.operation['x-codeSamples'][0].source}
                              </pre>
                            </section>
                          ) : null}

                          <div className="flex flex-wrap gap-3">
                            <button
                              type="button"
                              className="inline-flex items-center rounded-md border border-primary px-4 py-2 text-sm font-semibold text-primary hover:bg-primary/10"
                              onClick={() => {
                                setSelectedId(operation.id)
                                if (shouldOpenTesterOverlay()) setIsTesterOpen(true)
                              }}
                            >
                              Test this endpoint
                            </button>
                            <button
                              type="button"
                              className="inline-flex items-center rounded-md border border-border px-4 py-2 text-sm text-muted-foreground hover:border-foreground hover:text-foreground"
                              onClick={() => handleSelectOperation(operation.id)}
                            >
                              Jump to tester
                            </button>
                          </div>
                        </div>
                      </article>
                    )
                  })}
                </div>
                {hiddenCount > 0 ? (
                  <div className="flex justify-center">
                    <button
                      type="button"
                      className="inline-flex items-center rounded-md border border-border px-4 py-2 text-sm font-medium text-muted-foreground hover:border-foreground hover:text-foreground"
                      onClick={() =>
                        setVisibleCounts((prev) => ({
                          ...prev,
                          [category.tag]: Math.min(
                            totalCount,
                            (prev[category.tag] ?? CATEGORY_PAGE_SIZE) + CATEGORY_PAGE_SIZE
                          ),
                        }))
                      }
                    >
                      Show {Math.min(CATEGORY_PAGE_SIZE, hiddenCount)} more endpoints
                    </button>
                  </div>
                ) : null}
              </div>
              )
            })}
            {!categories.length ? (
              <EmptyState
                icon={<SearchX className="h-8 w-8" aria-hidden="true" />}
                title="No endpoints match your filters."
                description="Try adjusting the method filters or clearing the search query."
              />
            ) : null}
          </div>
        </section>

        <aside className="hidden w-96 shrink-0 xl:block">
          <div className="sticky top-20 max-h-[calc(100vh-6rem)] overflow-y-auto">
            <TesterPanel
              key={selectedOperation?.id ?? 'tester'}
              operation={selectedOperation}
              baseUrl={baseUrl}
              setBaseUrl={setBaseUrl}
              baseUrlOptions={servers}
              apiKey={apiKey}
              setApiKey={setApiKey}
            />
          </div>
        </aside>
      </main>

      <footer className="border-t bg-card">
        <div className="mx-auto flex w-full max-w-screen-2xl flex-col gap-4 px-6 py-6 md:flex-row md:items-center md:justify-between">
          <div className="text-sm text-muted-foreground">© {new Date().getFullYear()} Open Mercato. All rights reserved.</div>
          <div className="flex flex-wrap items-center gap-4 text-sm text-muted-foreground">
            <Link href={docsUrl} target="_blank" rel="noreferrer" className="hover:text-foreground hover:underline">
              Documentation
            </Link>
            <Link
              href="https://openmercato.com/privacy"
              target="_blank"
              rel="noreferrer"
              className="hover:text-foreground hover:underline"
            >
              Privacy
            </Link>
            <Link
              href="https://openmercato.com/terms"
              target="_blank"
              rel="noreferrer"
              className="hover:text-foreground hover:underline"
            >
              Terms
            </Link>
          </div>
        </div>
      </footer>

      {isNavOpen ? (
        <MobileOverlay title="API categories" onClose={() => setIsNavOpen(false)}>
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">API Categories</h2>
              <button
                type="button"
                className="text-sm text-muted-foreground hover:text-foreground"
                onClick={() => setIsNavOpen(false)}
              >
                Close
              </button>
            </div>
            <div className="max-h-[70vh] space-y-4 overflow-y-auto">
              {categories.map((category) => (
                <div key={`mobile-${category.tag}`} className="space-y-2">
                  <div className="font-semibold text-foreground">{category.tag}</div>
                  <ul className="space-y-2">
                    {category.operations.map((operation) => (
                      <li key={`mobile-${operation.id}`}>
                        <button
                          type="button"
                          className={`flex w-full items-center gap-2 rounded-md border px-3 py-2 text-left text-sm ${
                            selectedOperation?.id === operation.id
                              ? 'border-accent-indigo text-foreground'
                              : 'border-border text-muted-foreground'
                          }`}
                          onClick={() => handleSelectOperation(operation.id)}
                        >
                          <span
                            className={`inline-flex min-w-[3rem] justify-center rounded border px-2 py-0.5 text-overline font-semibold uppercase ${
                              METHOD_STYLES[operation.method] ?? 'border border-border bg-muted text-foreground'
                            }`}
                          >
                            {operation.method}
                          </span>
                          <span className="truncate">{operation.path}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>
        </MobileOverlay>
      ) : null}

      {isTesterOpen ? (
        <MobileOverlay title="API tester" onClose={() => setIsTesterOpen(false)}>
          <TesterPanel
            key={`mobile-${selectedOperation?.id ?? 'tester'}`}
            operation={selectedOperation}
            baseUrl={baseUrl}
            setBaseUrl={setBaseUrl}
            baseUrlOptions={servers}
            apiKey={apiKey}
            setApiKey={setApiKey}
          />
        </MobileOverlay>
      ) : null}
    </div>
  )
}

function CodeSnippetTabs(props: { snippets: CodeSnippet[] }) {
  const { snippets } = props
  const [activeId, setActiveId] = useState(snippets[0]?.id ?? '')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    const first = snippets[0]?.id ?? ''
    setActiveId((current) => (snippets.some((snippet) => snippet.id === current) ? current : first))
  }, [snippets])

  useEffect(() => {
    setCopied(false)
  }, [activeId])

  useEffect(() => {
    if (!copied) return
    const timeout = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(timeout)
  }, [copied])

  if (!snippets.length) {
    return null
  }

  const activeSnippet = snippets.find((snippet) => snippet.id === activeId) ?? snippets[0]

  const handleCopy = async () => {
    if (!activeSnippet) return
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(activeSnippet.code)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {snippets.map((snippet) => (
            <button
              type="button"
              key={snippet.id}
              className={`rounded-md border px-3 py-1 text-xs font-semibold ${
                snippet.id === activeSnippet.id
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border text-muted-foreground hover:border-foreground hover:text-foreground'
              }`}
              onClick={() => setActiveId(snippet.id)}
            >
              {snippet.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="inline-flex items-center rounded-md border border-border px-3 py-1 text-xs font-semibold text-muted-foreground hover:border-foreground hover:text-foreground"
          onClick={handleCopy}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="max-h-80 overflow-auto rounded-md bg-muted px-3 py-2 text-xs leading-relaxed">
        {activeSnippet.code}
      </pre>
    </div>
  )
}

function MobileOverlay(props: { title: string; children: ReactNode; onClose: () => void }) {
  const { title, children, onClose } = props
  return (
    <div className="fixed inset-0 z-modal flex flex-col bg-background/95 backdrop-blur">
      <div className="border-b bg-card px-6 py-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-foreground">{title}</h2>
          <button
            type="button"
            className="rounded-md border border-border px-3 py-1 text-sm text-muted-foreground hover:border-foreground hover:text-foreground"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto px-6 py-4">{children}</div>
    </div>
  )
}

type TesterPanelProps = {
  operation: ExplorerOperation | null
  baseUrl: string
  setBaseUrl: (value: string) => void
  baseUrlOptions: ServerOption[]
  apiKey: string
  setApiKey: (value: string) => void
}

function TesterPanel(props: TesterPanelProps) {
  const { operation, baseUrl, setBaseUrl, baseUrlOptions, apiKey, setApiKey } = props
  const [pathValues, setPathValues] = useState<Record<string, string>>({})
  const [queryValues, setQueryValues] = useState<Record<string, string>>({})
  const [bodyContent, setBodyContent] = useState<string>('')
  const [parts, setParts] = useState(new Map<string, string | File>())
  const [response, setResponse] = useState<TestResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(false)

  const parameters = useMemo(
    () => (operation && Array.isArray(operation.operation?.parameters) ? operation.operation.parameters : []),
    [operation]
  )
  const pathParams = useMemo(
    () => parameters.filter((parameter: any) => parameter.in === 'path'),
    [parameters]
  )
  const queryParams = useMemo(
    () => parameters.filter((parameter: any) => parameter.in === 'query'),
    [parameters]
  )
  const requestVariant = useMemo(
    () => (operation ? pickContentVariant(operation.operation?.requestBody?.content) : null),
    [operation]
  )
  const fields = useMemo(() => {
    if (requestVariant?.mediaType !== 'multipart/form-data') return null
    const { entry } = requestVariant
    return multipartFields(entry?.schema, entry?.example ?? entry?.examples?.default?.value)
  }, [requestVariant])
  const mergedBaseUrls = useMemo(() => {
    if (!baseUrl) return baseUrlOptions
    if (baseUrlOptions.some((server) => server.url === baseUrl)) return baseUrlOptions
    return [...baseUrlOptions, { url: baseUrl }]
  }, [baseUrlOptions, baseUrl])

  const requestPreview = useMemo<RequestPreview | null>(() => {
    if (!operation) return null
    const method = operation.method.toUpperCase()
    const rawBase = baseUrl.trim()
    const normalizedBase = rawBase || PLACEHOLDER_BASE_URL
    const usesPlaceholderBase = !rawBase
    const baseWithSlash = normalizedBase.endsWith('/') ? normalizedBase : `${normalizedBase}/`
    const resolvedPath = applyPathParams(operation.path, pathValues)
    const relativePath = resolvedPath.replace(/^\//, '')

    let url: URL
    try {
      url = new URL(relativePath, baseWithSlash)
    } catch {
      return {
        method,
        url: '',
        headers: [],
        mediaType: requestVariant?.mediaType,
        usesPlaceholderBase,
        baseError: 'Base URL must be absolute (include protocol, e.g. https://api.example.com).',
      }
    }

    for (const [key, value] of Object.entries(queryValues)) {
      if (!value) continue
      url.searchParams.append(key, value)
    }

    const headers: Array<[string, string]> = [['Accept', 'application/json']]
    const trimmedKey = apiKey.trim()
    if (trimmedKey) {
      headers.push(['Authorization', `ApiKey ${trimmedKey}`])
      headers.push(['X-Api-Key', trimmedKey])
    }

    let body: string | FormData | undefined
    let jsonBody: unknown
    let bodyParseError: string | undefined

    if (requestVariant && method !== 'GET' && method !== 'HEAD') {
      if (!fields) headers.push(['Content-Type', requestVariant.mediaType])
      if (fields) {
        body = multipartBody(fields, parts)
      } else if (requestVariant.mediaType === 'application/json') {
        if (bodyContent.trim()) {
          try {
            jsonBody = JSON.parse(bodyContent)
            body = JSON.stringify(jsonBody)
          } catch {
            bodyParseError = 'Request body must be valid JSON.'
          }
        }
      } else {
        if (bodyContent) {
          body = bodyContent
        }
      }
    }

    const missingPathParam = pathParams.find((parameter: any) => parameter.required && !pathValues[parameter.name])

    return {
      method,
      url: url.toString(),
      headers,
      body,
      jsonBody,
      mediaType: requestVariant?.mediaType,
      usesPlaceholderBase,
      missingPathParam: missingPathParam?.name,
      bodyParseError,
    }
  }, [operation, baseUrl, pathValues, queryValues, apiKey, requestVariant, bodyContent, pathParams, fields, parts])

  const missingPart = fields?.some((field) => field.required && !(parts.get(field.name) ?? field.initial))

  const codeSnippets = useMemo<CodeSnippet[]>(() => {
    if (!requestPreview || requestPreview.baseError || missingPart) return []

    const snippets: CodeSnippet[] = []
    const { method, url, headers, body, jsonBody, mediaType } = requestPreview

    if (url) {
      const curlParts = [`curl -X ${method} '${escapeSingleQuotes(url)}'`]
      for (const [key, value] of headers) {
        curlParts.push(`  -H '${escapeSingleQuotes(`${key}: ${value}`)}'`)
      }
      if (body instanceof FormData) {
        for (const [name, value] of body) {
          if (typeof value === 'string') {
            curlParts.push(`  --form-string '${escapeSingleQuotes(`${name}=${value}`)}'`)
          } else {
            curlParts.push(`  -F '${escapeSingleQuotes(`${name}=@${JSON.stringify(value.name)}`)}'`)
          }
        }
      } else if (body) {
        curlParts.push(`  --data '${escapeSingleQuotes(body)}'`)
      }
      snippets.push({
        id: 'curl',
        label: 'cURL',
        language: 'bash',
        code: curlParts.join(' \\\n'),
      })

      const headerEntries =
        headers.length === 0
          ? ''
          : headers.map(([key, value]) => `  '${key}': '${escapeSingleQuotesForJs(value)}',`).join('\n')
      const tsLines: string[] = [
        `const url = '${escapeSingleQuotesForJs(url)}';`,
        headerEntries ? `const headers = {\n${headerEntries}\n};` : 'const headers = {};',
      ]

      if (body instanceof FormData) {
        tsLines.unshift('import { readFile } from "node:fs/promises";')
        tsLines.push('', 'const body = new FormData();')
        for (const [name, value] of body) {
          const part = typeof value === 'string'
            ? JSON.stringify(value)
            : `new File([await readFile(${JSON.stringify(value.name)})], ${JSON.stringify(value.name)})`
          tsLines.push(`body.append(${JSON.stringify(name)}, ${part});`)
        }
        tsLines.push(`const response = await fetch(url, { method: '${method}', headers, body });`)
      } else if (mediaType === 'application/json' && jsonBody !== undefined) {
        const payloadLiteral = JSON.stringify(jsonBody, null, 2)
        tsLines.push('', `const payload = ${payloadLiteral};`)
        tsLines.push(
          '',
          'const response = await fetch(url, {',
          `  method: '${method}',`,
          '  headers,',
          '  body: JSON.stringify(payload),',
          '});'
        )
      } else if (body) {
        tsLines.push('', `const body = \`${escapeBackticks(body)}\`;`)
        tsLines.push(
          '',
          'const response = await fetch(url, {',
          `  method: '${method}',`,
          '  headers,',
          '  body,',
          '});'
        )
      } else {
        tsLines.push(
          '',
          'const response = await fetch(url, {',
          `  method: '${method}',`,
          '  headers,',
          '});'
        )
      }
      tsLines.push('const data = await response.json();', 'console.log(data);')

      snippets.push({
        id: 'typescript',
        label: 'TypeScript',
        language: 'ts',
        code: tsLines.join('\n'),
      })

      const pythonLines: string[] = ["import requests", "", `url = '${escapeSingleQuotesForJs(url)}'`]
      if (headers.length) {
        const pythonHeaders = headers
          .map(([key, value]) => `    '${key}': '${escapeSingleQuotesForJs(value)}',`)
          .join('\n')
        pythonLines.push('headers = {', pythonHeaders, '}')
      } else {
        pythonLines.push('headers = {}')
      }

      if (body instanceof FormData) {
        pythonLines.unshift('from pathlib import Path')
        pythonLines.push('', 'files = [')
        for (const [name, value] of body) {
          const part = typeof value === 'string'
            ? `(None, ${JSON.stringify(value)})`
            : `(${JSON.stringify(value.name)}, Path(${JSON.stringify(value.name)}).read_bytes())`
          pythonLines.push(`    (${JSON.stringify(name)}, ${part}),`)
        }
        pythonLines.push(']', `response = requests.request('${method}', url, headers=headers, files=files)`)
      } else if (mediaType === 'application/json' && jsonBody !== undefined) {
        const pythonPayload = toPythonLiteral(jsonBody)
        pythonLines.push('', `payload = ${pythonPayload}`)
        pythonLines.push(
          `response = requests.request('${method}', url, headers=headers, json=payload)`
        )
      } else if (body) {
        pythonLines.push('', `data = ${toPythonLiteral(body)}`)
        pythonLines.push(`response = requests.request('${method}', url, headers=headers, data=data)`)
      } else {
        pythonLines.push('', `response = requests.request('${method}', url, headers=headers)`)
      }
      pythonLines.push('print(response.status_code)', 'print(response.text)')

      snippets.push({
        id: 'python',
        label: 'Python',
        language: 'python',
        code: pythonLines.join('\n'),
      })
    }

    return snippets
  }, [requestPreview, missingPart])

  useEffect(() => {
    const nextPath: Record<string, string> = {}
    for (const parameter of pathParams) {
      nextPath[parameter.name] = ''
    }
    const nextQuery: Record<string, string> = {}
    for (const parameter of queryParams) {
      nextQuery[parameter.name] = ''
    }
    setPathValues(nextPath)
    setQueryValues(nextQuery)

    if (requestVariant) {
      const example =
        requestVariant.entry?.example ??
        requestVariant.entry?.examples?.default?.value ??
        buildExampleFromSchema(requestVariant.entry?.schema)
      setBodyContent(example ? stringifyExample(requestVariant.mediaType, example) : '')
    } else {
      setBodyContent('')
    }
    setResponse(null)
    setError(null)
  }, [operation?.id, pathParams, queryParams, requestVariant])

  if (!operation) {
    return (
      <div className="rounded-lg border bg-card p-5 text-sm text-muted-foreground">
        Select an endpoint to start testing requests.
      </div>
    )
  }

  const handleSubmit = async () => {
    if (!operation || missingPart) return
    if (!baseUrl.trim()) {
      setError('Please provide a base URL for the request.')
      return
    }
    if (requestPreview?.baseError) {
      setError(requestPreview.baseError)
      return
    }
    if (requestPreview?.missingPathParam) {
      setError(`Path parameter "${requestPreview.missingPathParam}" is required.`)
      return
    }
    if (requestPreview?.bodyParseError) {
      setError(requestPreview.bodyParseError)
      return
    }
    if (!requestPreview) {
      setError('Unable to prepare the request. Check your input and try again.')
      return
    }

    setIsLoading(true)
    setError(null)
    setResponse(null)

    try {
      const started = performance.now()
      const headers = Object.fromEntries(requestPreview.headers)
      if (new URL(requestPreview.url, window.location.href).origin === window.location.origin) {
        headers['x-om-unauthorized-redirect'] = '0'
        headers['x-om-forbidden-redirect'] = '0'
      }
      const { response: res } = await apiCall(requestPreview.url, {
        method: requestPreview.method,
        headers,
        body: requestPreview.body,
      }, { inheritScopedHeaders: false, parse: async () => null })
      const duration = performance.now() - started
      const text = await res.text()
      let parsed: unknown | undefined
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = undefined
      }
      setResponse({
        status: res.status,
        ok: res.ok,
        durationMs: Math.round(duration),
        body: text,
        parsed,
      })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Request failed. Check your network connection.')
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div className="flex flex-col gap-4 rounded-lg border bg-card p-5 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Interactive tester</h2>
          <p className="text-xs text-muted-foreground">
            Provide the endpoint parameters and your API key to execute a live request.
          </p>
        </div>
        <span
          className={`inline-flex min-w-[3rem] justify-center rounded border px-2 py-0.5 text-overline font-semibold uppercase ${
            METHOD_STYLES[operation.method] ?? 'border border-border bg-muted text-foreground'
          }`}
        >
          {operation.method}
        </span>
      </div>

      <div className="space-y-2 text-xs">
        <div className="font-semibold text-foreground">Endpoint</div>
        <code className="rounded-md bg-muted px-3 py-2 text-xs text-primary">{operation.path}</code>
      </div>

      <label className="space-y-2 text-sm">
        <span className="font-medium text-foreground">Base URL</span>
        <Select value={baseUrl} onValueChange={(value) => setBaseUrl(value)}>
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {mergedBaseUrls.map((server) => (
              <SelectItem key={server.url} value={server.url}>
                {server.url} {server.description ? `— ${server.description}` : ''}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {!baseUrl.trim() && requestPreview?.usesPlaceholderBase ? (
          <p className="text-xs text-muted-foreground">
            Examples default to {PLACEHOLDER_BASE_URL}. Update the base URL to match your environment.
          </p>
        ) : null}
        {requestPreview?.baseError ? (
          <p className="text-xs text-destructive">{requestPreview.baseError}</p>
        ) : null}
      </label>

      <label className="space-y-2 text-sm">
        <span className="font-medium text-foreground">API key</span>
        <Input
          type="text"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder="Paste your API key secret (omk_…)"
        />
      </label>

      {pathParams.length ? (
        <section className="space-y-2 text-sm">
          <div className="font-medium text-foreground">Path parameters</div>
          <div className="space-y-3">
            {pathParams.map((parameter: any) => (
              <label key={parameter.name} className="space-y-1">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>{parameter.name}</span>
                  {parameter.required ? <span className="text-status-warning-text">required</span> : null}
                </div>
                <Input
                  type="text"
                  value={pathValues[parameter.name] ?? ''}
                  onChange={(event) =>
                    setPathValues((prev) => ({
                      ...prev,
                      [parameter.name]: event.target.value,
                    }))
                  }
                  placeholder={parameter.description ?? ''}
                />
              </label>
            ))}
          </div>
        </section>
      ) : null}

      {queryParams.length ? (
        <section className="space-y-2 text-sm">
          <div className="font-medium text-foreground">Query parameters</div>
          <div className="space-y-3">
            {queryParams.map((parameter: any) => (
              <label key={parameter.name} className="space-y-1">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>{parameter.name}</span>
                  {parameter.required ? <span className="text-status-warning-text">required</span> : null}
                </div>
                <Input
                  type="text"
                  value={queryValues[parameter.name] ?? ''}
                  onChange={(event) =>
                    setQueryValues((prev) => ({
                      ...prev,
                      [parameter.name]: event.target.value,
                    }))
                  }
                  placeholder={parameter.description ?? ''}
                />
              </label>
            ))}
          </div>
        </section>
      ) : null}

      {requestVariant ? (
        <section className="space-y-2 text-sm">
          <div className="flex items-center justify-between">
            <span className="font-medium text-foreground">Request body</span>
            <span className="text-xs text-muted-foreground">{requestVariant.mediaType}</span>
          </div>
          {fields ? fields.map((field) => (
            <label key={field.name} className="block space-y-1">
              <span>{field.name}{field.required && ' *'}</span>
              <Input
                type={field.file ? 'file' : 'text'}
                name={field.name}
                required={field.required}
                defaultValue={field.file ? undefined : field.initial}
                onChange={(event) => {
                  const value = field.file ? event.target.files?.[0] ?? '' : event.target.value
                  setParts((previous) => new Map(previous).set(field.name, value))
                }}
              />
            </label>
          )) : (
            <Textarea
              value={bodyContent}
              onChange={(event) => setBodyContent(event.target.value)}
              rows={8}
              className="font-mono text-xs"
              placeholder="Provide request payload"
            />
          )}
        </section>
      ) : null}

      {requestPreview?.bodyParseError ? (
        <div className="rounded border border-status-warning-border bg-status-warning-bg px-3 py-2 text-xs text-status-warning-text">
          {requestPreview.bodyParseError}
        </div>
      ) : null}

      {codeSnippets.length ? (
        <section className="space-y-2 text-sm">
          <div className="font-medium text-foreground">Request examples</div>
          <CodeSnippetTabs snippets={codeSnippets} />
        </section>
      ) : null}

      <Button type="button" onClick={handleSubmit} disabled={isLoading || missingPart}>
        {isLoading ? 'Sending…' : 'Send request'}
      </Button>

      {error ? <div className="rounded border border-status-error-border bg-status-error-bg px-3 py-2 text-xs text-status-error-text">{error}</div> : null}

      {response ? (
        <section className="space-y-2 text-sm">
          <div className="flex items-center justify-between">
            <div className="font-medium text-foreground">
              Response · <span className={response.ok ? 'text-status-success-text' : 'text-destructive'}>{response.status}</span>
            </div>
            <div className="text-xs text-muted-foreground">{response.durationMs} ms</div>
          </div>
          <pre className="max-h-80 overflow-auto rounded-md bg-muted px-3 py-2 text-xs leading-relaxed">
            {response.parsed ? formatJson(response.parsed) : response.body || '(empty response)'}
          </pre>
        </section>
      ) : null}
    </div>
  )
}
