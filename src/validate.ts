import { Ajv2020 } from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import type { FormatsPlugin } from 'ajv-formats'

// ajv-formats is CommonJS. Node hands over its whole module, a bundler hands over its default
// export: either way this is the plugin.
const addFormats = (formats as unknown as { default?: FormatsPlugin }).default ?? (formats as unknown as FormatsPlugin)

export interface Violation {
  path: string
  message: string
}

/**
 * Compiles a ShapeHub JSON Schema into a client-side pre-check. Passing it is not RDF or SHACL
 * validity: the server remains the authority and may still refuse the write.
 */
export function compileValidator(schema: object): (document: Record<string, unknown>) => Violation[] {
  const ajv = new Ajv2020({ allErrors: true, strict: false })
  addFormats(ajv)
  const validate = ajv.compile(schema)
  return document => validate(document)
    ? []
    : (validate.errors ?? []).map(error => ({
        path: error.instancePath.replace(/^\//, '') || (error.params as { missingProperty?: string }).missingProperty || '(document)',
        message: error.message ?? 'is invalid',
      }))
}
