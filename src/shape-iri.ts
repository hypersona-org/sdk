// Shape IRIs in two spellings (THU-782): notes@1.1.0#Note, the form to use, is the alias of notes/1.1.0#Note, the form
// Hypersona registered first and still accepts. notes@1.1#Note names every 1.1.x version and notes@1#Note every 1.x.

/** A version number part: no leading zero, at most six digits. */
const PART = /^(?:0|[1-9]\d{0,5})$/
const SPELLED = /^([^#@]+)([@/])([\d.]+)(#.*)?$/

interface Named {
  /** The package address, without its version. */
  pkg: string
  separator: '@' | '/'
  /** One part for a major range, two for a minor range, three for an exact version. */
  version: string[]
  /** The `#` and shape name, or '' for a version address. */
  fragment: string
}

/** The parts of an IRI that names a version after `@` (exact or a range) or after `/` (exact only). */
function named(iri: string): Named | undefined {
  const match = SPELLED.exec(iri)
  if (!match) return undefined
  const separator = match[2] as '@' | '/'
  const version = match[3]!.split('.')
  if (!version.every(part => PART.test(part)) || version.length > 3) return undefined
  if (separator === '/' && version.length !== 3) return undefined
  return { pkg: match[1]!, separator, version, fragment: match[4] ?? '' }
}

/** The @ form of a shape IRI or a version address: `.../notes/1.1.0#Note` becomes `.../notes@1.1.0#Note`. */
export function atForm(iri: string): string {
  const parts = named(iri)
  return parts?.separator === '/' ? `${parts.pkg}@${parts.version.join('.')}${parts.fragment}` : iri
}

/** The slash form of an exact @ IRI: `.../notes@1.1.0#Note` becomes `.../notes/1.1.0#Note`. A range stays as it is. */
export function slashForm(iri: string): string {
  const parts = named(iri)
  return parts?.separator === '@' && parts.version.length === 3 ? `${parts.pkg}/${parts.version.join('.')}${parts.fragment}` : iri
}

/** True when two IRIs name the same shape version, in either spelling: `.../notes@1.1.0#Note` and `.../notes/1.1.0#Note`. */
export function sameVersion(one: string, other: string): boolean {
  return slashForm(one) === slashForm(other)
}

/** The package address of a version address in either spelling, and its version: `.../notes@1.1.0` gives `.../notes`, `1.1.0`. */
export function splitVersion(address: string): { pkg: string, version: string } | undefined {
  const parts = named(address)
  return parts?.version.length === 3 && parts.fragment === '' ? { pkg: parts.pkg, version: parts.version.join('.') } : undefined
}

/**
 * The kind a version belongs to, as a search names it: `.../notes@1.1.0#Note` or `.../notes/1.1.0#Note` gives
 * `.../notes@1#Note`, every 1.x. A grant covers the same versions. Any other IRI is returned as it is.
 */
export function kindOf(iri: string): string {
  const parts = named(iri)
  return parts?.version.length === 3 ? `${parts.pkg}@${parts.version[0]}${parts.fragment}` : iri
}

/**
 * True when two shape IRIs, in either spelling, name the same shape of the same package within one major version, as
 * a grant and a search take it: `.../notes@1.0.0#Note` and `.../notes@1.1.0#Note` are compatible, `.../notes@2.0.0#Note`
 * is not. A range on either side, `.../notes@1#Note` or `.../notes@1.1#Note`, is compatible with the versions in it.
 * It compares names only: a shape that extends another is not compatible with it here, though a search finds it.
 */
export function compatibleWith(one: string, other: string): boolean {
  const a = named(one)
  const b = named(other)
  if (!a || !b) return sameVersion(one, other)
  if (a.pkg !== b.pkg || a.fragment !== b.fragment) return false
  const compared = a.version.length === 3 && b.version.length === 3 ? 1 : Math.min(a.version.length, b.version.length)
  return a.version.slice(0, compared).every((part, index) => b.version[index] === part)
}
