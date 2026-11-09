import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'

export interface Violation {
  path: string
  message: string
}

/**
 * Compiles a ShapeHub JSON Schema into a client-side pre-check. Passing it is not RDF or SHACL
 * validity: the server remains the authority and may still refuse the write.
 */
export function compileValidator(schema: object): (document: Record<string, unknown>) => Violation[] {
  const ajv = new Ajv2020.default({ allErrors: true, strict: false })
  addFormats.default(ajv)
  const validate = ajv.compile(schema)
  return document => validate(document)
    ? []
    : (validate.errors ?? []).map(error => ({
        path: error.instancePath.replace(/^\//, '') || (error.params as { missingProperty?: string }).missingProperty || '(document)',
        message: error.message ?? 'is invalid',
      }))
}
