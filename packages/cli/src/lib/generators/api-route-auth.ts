import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript-js'
import { hasStaffApiAuthGuards, isAlternativeApiAuth, readApiAuthMode, readApiMethodMetadata, type RequireAuth } from '@open-mercato/shared/modules/api-auth'
import type { HttpMethod } from '@open-mercato/shared/modules/registry'

export type ApiRouteAuthEntry = {
  path: string
  method: HttpMethod
  mode: RequireAuth | undefined
}

function importsCustomerAuth(sourceFile: string): boolean {
  const parsed = ts.createSourceFile(sourceFile, fs.readFileSync(sourceFile, 'utf8'), ts.ScriptTarget.Latest)
  return parsed.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !statement.importClause || !ts.isStringLiteral(statement.moduleSpecifier)) {
      return false
    }
    const specifier = statement.moduleSpecifier.text
    const importPath = specifier.startsWith('.') ? path.resolve(path.dirname(sourceFile), specifier) : specifier
    return /(?:^|\/)customer_accounts\/lib\/customerAuth(?:\.[cm]?[jt]s)?$/.test(importPath.replaceAll('\\', '/'))
  })
}

export function inspectApiRouteAuth(
  sourceFile: string,
  path: string,
  methods: HttpMethod[],
  metadata: unknown,
): ApiRouteAuthEntry[] {
  return methods.map((method) => {
    const source = readApiMethodMetadata(metadata, method)
    const mode = readApiAuthMode(source?.requireAuth)
    const route = `${method} ${path} (${sourceFile})`
    if (mode === 'invalid') {
      throw new Error(`[generate] Invalid requireAuth for ${route}. Use true, false, 'customer', 'scim', or 'custom'.`)
    }
    if (isAlternativeApiAuth(mode) && source && hasStaffApiAuthGuards(source)) {
      throw new Error(`[generate] Staff authorization metadata cannot be used with requireAuth: '${mode}' for ${route}.`)
    }
    if (mode === 'customer' && /\.[cm]?tsx?$/.test(sourceFile) && !importsCustomerAuth(sourceFile)) {
      throw new Error(`[generate] Customer-authenticated route must import customer auth for ${route}.`)
    }
    if (mode === false && path.split('/').includes('portal')) {
      console.warn(`[generate] Portal route uses requireAuth: false for ${route}. Use 'customer' when a customer session is required.`)
    }
    return { path, method, mode }
  })
}
