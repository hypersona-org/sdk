/**
 * How a property's value is read and written. `iri` is a link to another resource or node, given as its IRI. `node` is
 * a nested node described by `properties`, stored in the same document. `decimal` is an `xsd:decimal`, read and written
 * as text such as `"12.50"`, so that no digit is lost the way a JavaScript number can lose one.
 */
export type PropertyKind = 'string' | 'date' | 'dateTime' | 'boolean' | 'integer' | 'number' | 'decimal' | 'enum' | 'iri' | 'node'

/** What the text of a `decimal` looks like: digits with an optional sign and point, as ShapeHub's schema says it. */
export const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)$/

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
  /** Set when the property may hold several values. The typed API then exposes an array, in no particular order. */
  readonly many?: true
  /** Nested nodes only: the nested node's properties. */
  readonly properties?: Readonly<Record<string, PropertyBinding>>
  /**
   * Nested nodes only: the nested shape's term in the context (`WorkoutSet`) and its class. A binding generated with it
   * writes each nested node with that `@type`, so the context's short names apply inside it and the node is typed in
   * the data. A binding generated before has none, and its nested nodes are written untyped, with full IRIs.
   */
  readonly node?: { readonly name: string, readonly targetClass: string }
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

/**
 * Why a document does not fit the shape. `unreadable`: it is RDF but could not be parsed now, for example its JSON-LD
 * is broken or a context on another site could not be loaded. `list` skips it like `not-this-shape`; sync keeps the row
 * it already holds for it, so a passing failure never removes a row. `outside-enumeration`: text or a blank node stands
 * where a choice belongs. The address of a choice the binding does not know is no mismatch: it reads as that address.
 */
export type ShapeMismatchCode = 'not-this-shape' | 'missing-required' | 'outside-enumeration' | 'unreadable'

export class ShapeMismatchError extends Error {
  readonly code: ShapeMismatchCode

  constructor(code: ShapeMismatchCode, message: string) {
    super(message)
    this.name = 'ShapeMismatchError'
    this.code = code
  }
}
