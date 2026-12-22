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

/**
 * True when two IRIs name the same shape version, in either spelling and at either address of its package:
 * `.../notes@1.1.0#Note` and `.../notes/1.1.0#Note`, `https://shapehub.org/hypersona/notes@1.1.0#Note` and
 * `https://hypersona.org/shapehub/notes@1.1.0#Note`.
 */
export function sameVersion(one: string, other: string): boolean {
  return registered(slashForm(one)) === registered(slashForm(other))
}

// A package has two addresses (THU-860). ShapeHub has an address of its own, https://shapehub.org, where every package
// is {developer}/{package} and Hypersona's own packages have the developer name hypersona. A package is registered
// under the address it had before: https://hypersona.org/shapehub/{package} for Hypersona's own, and
// {service}/shapes/{developer}/{package} for a developer's. Both name the same package, and Hypersona reads both.

/** The hosted ShapeHubs and the Hypersona each belongs to. Any other Hypersona serves ShapeHub at `{service}/shapes`. */
const HUBS: readonly { hub: string, service: string }[] = [
  { hub: 'https://shapehub.org', service: 'https://app.hypersona.org' },
  { hub: 'https://staging.shapehub.org', service: 'https://app.staging.hypersona.org' },
]
/** Where Hypersona's own packages are registered. */
const SHIPPED = 'https://hypersona.org/shapehub'
/** The developer name of Hypersona's own packages on ShapeHub. Nobody else can take it. */
const HYPERSONA = 'hypersona'
const SEGMENT = '[a-z0-9][a-z0-9-]{0,62}'
const AT_HUB = new RegExp(`^/(${SEGMENT})/(${SEGMENT})(?=$|[@/#])`)
const OWN_UNDER_SHAPES = new RegExp(`^(https?://[^/]+)/shapes/${HYPERSONA}/(${SEGMENT})(?=$|[@/#])`)

/**
 * ShapeHub's address for a Hypersona: `https://shapehub.org` for `https://app.hypersona.org`, and `{service}/shapes`
 * for any other, such as a local one. Given a ShapeHub address, the same address.
 */
export function shapeHubOf(service: string): string {
  const known = HUBS.find(each => each.service === service || each.hub === service)
  return known ? known.hub : `${service}/shapes`
}

/** The Hypersona a ShapeHub address belongs to, and any other address as it is: the opposite of {@link shapeHubOf}. */
export function serviceOf(address: string): string {
  return HUBS.find(each => each.hub === address)?.service ?? address
}

/**
 * The address a package is registered under, for a package, a version or a shape named at ShapeHub's own address:
 * `https://shapehub.org/hypersona/notes@1.1.0#Note` gives `https://hypersona.org/shapehub/notes@1.1.0#Note`, and
 * `https://shapehub.org/sam/recipes` gives `https://app.hypersona.org/shapes/sam/recipes`. Any other IRI is returned
 * as it is. Use it to compare, never to rewrite what a document or a package says.
 */
export function registered(iri: string): string {
  for (const { hub, service } of HUBS) {
    if (!iri.startsWith(`${hub}/`)) continue
    const rest = iri.slice(hub.length)
    const match = AT_HUB.exec(rest)
    if (!match) return iri
    const tail = rest.slice(match[0].length)
    return match[1] === HYPERSONA ? `${SHIPPED}/${match[2]}${tail}` : `${service}/shapes/${match[1]}/${match[2]}${tail}`
  }
  // On a Hypersona with no ShapeHub address of its own, its own packages are also at {service}/shapes/hypersona/.
  const own = OWN_UNDER_SHAPES.exec(iri)
  return own ? `${SHIPPED}/${own[2]}${iri.slice(own[0].length)}` : iri
}

/**
 * The address of a package, a version or a shape on ShapeHub, for one named by the address it is registered under on
 * `service`: `https://hypersona.org/shapehub/notes@1.1.0#Note` gives `https://shapehub.org/hypersona/notes@1.1.0#Note`.
 * Any other IRI is returned as it is.
 */
export function atShapeHub(iri: string, service = 'https://app.hypersona.org'): string {
  const hub = shapeHubOf(serviceOf(service))
  const known = registered(iri)
  const shipped = new RegExp(`^/(${SEGMENT})(?=$|[@/#])`).exec(known.startsWith(`${SHIPPED}/`) ? known.slice(SHIPPED.length) : '')
  if (shipped) return `${hub}/${HYPERSONA}/${known.slice(SHIPPED.length + 1)}`
  const developers = `${serviceOf(service)}/shapes`
  return known.startsWith(`${developers}/`) && AT_HUB.test(known.slice(developers.length)) ? `${hub}${known.slice(developers.length)}` : iri
}

/**
 * Where `service` serves a file of a version, such as its context, for a file named at either address of its package:
 * `https://shapehub.org/hypersona/notes/1.0.0/Memory.context.jsonld` gives `{service}/shapes/notes/1.0.0/Memory.context.jsonld`,
 * the same file. An app reads the files of shapes from the Hypersona it talks to, so one origin serves all it fetches.
 */
export function servedBy(address: string, service: string): string {
  const known = registered(address)
  return known.startsWith(`${SHIPPED}/`) ? `${service}/shapes/${known.slice(SHIPPED.length + 1)}` : known
}

/**
 * The address to write for a file of a version that `service`'s ShapeHub lists at its own address, with the version
 * after `@`: `https://shapehub.org/hypersona/notes/1.0.0/Memory.context.jsonld` gives
 * `https://shapehub.org/hypersona/notes@1.0.0/Memory.context.jsonld`. Undefined for a file listed anywhere else, such as
 * under `{service}/shapes`, which a document names as it is listed.
 */
export function atHubFile(address: string, service: string): string | undefined {
  const hub = HUBS.find(each => each.service === service)?.hub
  if (hub === undefined || !address.startsWith(`${hub}/`)) return undefined
  const rest = address.slice(hub.length)
  const pkg = AT_HUB.exec(rest)
  const file = pkg ? /^[@/]((?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2})\/([A-Za-z0-9._-]+)$/.exec(rest.slice(pkg[0].length)) : null
  return pkg && file ? `${hub}${pkg[0]}@${file[1]}/${file[2]}` : undefined
}

/** True when two addresses name the same package, at either address of it. */
export function samePackage(one: string, other: string): boolean {
  return registered(one) === registered(other)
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
  if (!samePackage(a.pkg, b.pkg) || a.fragment !== b.fragment) return false
  const compared = a.version.length === 3 && b.version.length === 3 ? 1 : Math.min(a.version.length, b.version.length)
  return a.version.slice(0, compared).every((part, index) => b.version[index] === part)
}

/** A choice's address: its package, its version when the address has one, and its name. */
function choice(iri: string): { pkg: string, major?: string, fragment: string } | undefined {
  const parts = named(iri)
  if (parts) return parts.version.length === 3 && parts.fragment.length > 1 ? { pkg: parts.pkg, major: parts.version[0]!, fragment: parts.fragment } : undefined
  const hash = iri.indexOf('#')
  return hash > 0 && hash < iri.length - 1 ? { pkg: iri.slice(0, hash), fragment: iri.slice(hash) } : undefined
}

/**
 * The short name of a choice of a list, for the address a document holds, undefined when the list has no such choice.
 *
 * A package can name its choices under the address of one version, `.../garden/1.0.0#Sun-shade`, so the next version of
 * the package gives the same choice another address. An address of the same choice in another version of the same major,
 * or under the package without a version, `.../garden#Sun-shade`, is therefore the same choice. An exact match comes first.
 */
export function choiceNamed(values: Readonly<Record<string, string>>, iri: string): string | undefined {
  const entries = Object.entries(values)
  const exact = entries.find(([, value]) => value === iri)
  if (exact) return exact[0]
  const held = choice(iri)
  if (!held) return undefined
  return entries.find(([, value]) => {
    const known = choice(value)
    // Without a version on either side the two are plain addresses, and those differ.
    if (!known || (held.major === undefined && known.major === undefined)) return false
    return held.fragment === known.fragment && samePackage(held.pkg, known.pkg)
      && (held.major === undefined || known.major === undefined || held.major === known.major)
  })?.[0]
}
