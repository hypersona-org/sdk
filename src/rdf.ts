import type { JsonLd } from 'jsonld/jsonld-spec.js'
import jsonld from 'jsonld'
import { Parser } from 'n3'

export type Term =
  | { kind: 'iri', value: string }
  | { kind: 'blank', value: string }
  | { kind: 'literal', value: string, datatype: string, language?: string }

export interface Triple {
  subject: Term
  predicate: string
  object: Term
}

export type ContextLoader = (url: string) => Promise<unknown>

const N3_FORMATS: Record<string, string> = {
  'text/turtle': 'text/turtle',
  'application/trig': 'application/trig',
  'application/n-quads': 'application/n-quads',
  'application/n-triples': 'application/n-triples',
}

export function isRdf(mediaType: string): boolean {
  const type = essence(mediaType)
  return type === 'application/ld+json' || type in N3_FORMATS
}

export async function parseRdf(text: string, mediaType: string, base: string, loadContext: ContextLoader): Promise<Triple[]> {
  const type = essence(mediaType)
  if (type === 'application/ld+json') {
    const quads = await jsonld.toRDF(JSON.parse(text) as JsonLd, {
      base,
      documentLoader: async (url: string) => ({ contextUrl: undefined, documentUrl: url, document: await loadContext(url) as JsonLd }),
    }) as unknown as RdfjsQuad[]
    return quads.map(triple)
  }
  const format = N3_FORMATS[type]
  if (!format) {
    throw new Error(`${type} is not RDF`)
  }
  return (new Parser({ baseIRI: base, format }).parse(text) as unknown as RdfjsQuad[]).map(triple)
}

interface RdfjsTerm {
  termType: string
  value: string
  datatype?: { value: string }
  language?: string
}

interface RdfjsQuad {
  subject: RdfjsTerm
  predicate: RdfjsTerm
  object: RdfjsTerm
}

function triple(quad: RdfjsQuad): Triple {
  return { subject: term(quad.subject), predicate: quad.predicate.value, object: term(quad.object) }
}

function term(t: RdfjsTerm): Term {
  switch (t.termType) {
    case 'NamedNode':
      return { kind: 'iri', value: t.value }
    case 'BlankNode':
      return { kind: 'blank', value: t.value }
    default:
      return {
        kind: 'literal',
        value: t.value,
        datatype: t.datatype?.value ?? 'http://www.w3.org/2001/XMLSchema#string',
        ...(t.language ? { language: t.language } : {}),
      }
  }
}

function essence(mediaType: string): string {
  return mediaType.split(';')[0]!.trim().toLowerCase()
}
