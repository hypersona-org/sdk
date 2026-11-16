export type PropertyKind = 'string' | 'dateTime' | 'boolean' | 'integer' | 'number' | 'enum'

export interface PropertyBinding {
  readonly iri: string
  readonly kind: PropertyKind
  readonly required: boolean
  /**
   * Set when the schema's `sensitive` annotation is `true`.
   * A mark only: reads and writes still include the property, and it grants nothing.
   */
  readonly sensitive?: true
  /** Plain strings only: the least number of characters the shape accepts. The client refuses a shorter value before it writes. */
  readonly minLength?: number
  /** Enumerations only: short name to full IRI. The short name is what the typed API exposes. */
  readonly values?: Readonly<Record<string, string>>
}

/**
 * What the generator derived from one ShapeHub shape. It is a typing aid.
 * It does not validate RDF or SHACL and it does not confer any permission.
 */
export interface ShapeBinding<T> {
  readonly package: { readonly slug: string, readonly version: string }
  readonly name: string
  readonly iri: string
  readonly targetClass: string
  readonly properties: Readonly<Record<string, PropertyBinding>>
  /** Phantom member that carries the TypeScript type. Never set at runtime. */
  readonly type?: T
}

export class UnsupportedShapeError extends Error {
  readonly code: string
  readonly path: string

  constructor(code: string, path: string, detail: string) {
    super(`Unsupported shape construct at ${path} (${code}): ${detail}`)
    this.name = 'UnsupportedShapeError'
    this.code = code
    this.path = path
  }
}

export type ShapeMismatchCode = 'not-this-shape' | 'missing-required' | 'outside-enumeration'

export class ShapeMismatchError extends Error {
  readonly code: ShapeMismatchCode

  constructor(code: ShapeMismatchCode, message: string) {
    super(message)
    this.name = 'ShapeMismatchError'
    this.code = code
  }
}
