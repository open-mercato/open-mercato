export interface GeneratorPluginBootstrapRegistration {
  /** Name of the variable exported from this plugin's output file, e.g. 'securityMfaProviderEntries' */
  entriesExportName: string
  /** Full TypeScript import statements needed for the registration call (e.g. the register function) */
  registrationImports: string[]
  /** Build the registration call expression, receives the entries variable name */
  buildCall: (entriesExportName: string) => string
}

/** One convention file a generator plugin discovered in an enabled module. */
export interface GeneratorPluginEntry {
  moduleId: string
  /** Absolute path of the file the generated code imports (may be a built `dist` file for package modules). */
  sourceFile: string
  /** Module specifier used in the generated import. */
  importPath: string
  /** Namespace import name passed to `configExpr`. */
  importName: string
  /** Reads `sourceFile` as UTF-8 text. */
  readSource: () => string
}

export interface GeneratorPluginValidationContext {
  pluginId: string
  /** Entries in module order; empty when no enabled module provides the convention file. */
  entries: GeneratorPluginEntry[]
}

export interface GeneratorPlugin {
  /** Unique ID, e.g. 'security.mfa-providers' */
  id: string
  /** Convention file path relative to module root, e.g. 'security.mfa-providers.ts' */
  conventionFile: string
  /** Import variable prefix used in generated code, e.g. 'SECURITY_MFA_PROVIDERS' */
  importPrefix: string
  /** Build the TypeScript entry expression for each discovered module */
  configExpr: (importName: string, moduleId: string) => string
  /** Output filename relative to the generated output directory, e.g. 'security-mfa-providers.generated.ts' */
  outputFileName: string
  /** Generate the full TypeScript file content from collected imports and entry literals */
  buildOutput: (params: { importSection: string; entriesLiteral: string }) => string
  /**
   * When present, contributes a registration call to the auto-generated
   * `bootstrap-registrations.generated.ts` file. This lets modules inject
   * bootstrap-time side effects without bootstrap.ts knowing about them.
   */
  bootstrapRegistration?: GeneratorPluginBootstrapRegistration
  /**
   * Marks the plugin as load-bearing: when its `generators.ts` fails to load, or the
   * plugin definition is invalid, `yarn generate` fails with the error instead of
   * skipping the plugin with a warning. Write the literal `required: true` in the
   * plugin object so the marker is visible to static analysis even when the file
   * cannot be imported.
   */
  required?: boolean
  /**
   * Optional validation hook run by `yarn generate` after discovery and before any plugin
   * output is written. Throw to reject the discovered entries: for a `required: true` plugin
   * generation fails with the error, otherwise a `[generate]` warning is printed and the
   * output is still written. Entries are not imported (their runtime imports are not
   * resolvable at generate time); validate from paths and source text.
   */
  validate?: (context: GeneratorPluginValidationContext) => void | Promise<void>
}
