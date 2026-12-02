import { describe, expect, it } from 'vitest'
import { atForm, compatibleWith, kindOf, sameVersion, slashForm, splitVersion } from '../src/shape-iri.js'

const HUB = 'https://hypersona.org/shapehub'

describe('the two spellings of a shape IRI (THU-782)', () => {
  it('writes a slash IRI or address in the @ form', () => {
    expect(atForm(`${HUB}/todo/1.5.0#Todo`)).toBe(`${HUB}/todo@1.5.0#Todo`)
    expect(atForm(`${HUB}/todo/1.5.0`)).toBe(`${HUB}/todo@1.5.0`)
    expect(atForm('https://app.hypersona.org/shapes/ruben/board/0.1.0#Task')).toBe('https://app.hypersona.org/shapes/ruben/board@0.1.0#Task')
  })

  it('leaves an IRI alone that is already @ or names no version', () => {
    for (const iri of [`${HUB}/todo@1.5.0#Todo`, `${HUB}/todo@1#Todo`, `${HUB}/todo`, 'https://schema.org/Action', `${HUB}/todo/01.5.0#Todo`]) {
      expect(atForm(iri)).toBe(iri)
    }
  })

  it('writes an exact @ IRI in the slash form, and keeps a range as it is', () => {
    expect(slashForm(`${HUB}/todo@1.5.0#Todo`)).toBe(`${HUB}/todo/1.5.0#Todo`)
    expect(slashForm(`${HUB}/todo@1.5.0`)).toBe(`${HUB}/todo/1.5.0`)
    expect(slashForm(`${HUB}/todo@1.5#Todo`)).toBe(`${HUB}/todo@1.5#Todo`)
    expect(slashForm(`${HUB}/todo@1#Todo`)).toBe(`${HUB}/todo@1#Todo`)
    expect(slashForm(`${HUB}/todo/1.5.0#Todo`)).toBe(`${HUB}/todo/1.5.0#Todo`)
  })

  it('takes both spellings of one version as the same shape, and nothing else', () => {
    expect(sameVersion(`${HUB}/todo@1.5.0#Todo`, `${HUB}/todo/1.5.0#Todo`)).toBe(true)
    expect(sameVersion(`${HUB}/todo@1.5.0#Todo`, `${HUB}/todo@1.5.0#Todo`)).toBe(true)
    expect(sameVersion(`${HUB}/todo@1.5.0#Todo`, `${HUB}/todo/1.5.1#Todo`)).toBe(false)
    expect(sameVersion(`${HUB}/todo@1.5#Todo`, `${HUB}/todo/1.5.0#Todo`)).toBe(false)
    expect(sameVersion(`${HUB}/todo@1.5.0#Todo`, `${HUB}/todo@1.5.0#Status`)).toBe(false)
  })

  it('splits a version address in either spelling into its package and version', () => {
    expect(splitVersion(`${HUB}/todo@1.5.0`)).toEqual({ pkg: `${HUB}/todo`, version: '1.5.0' })
    expect(splitVersion(`${HUB}/todo/1.5.0`)).toEqual({ pkg: `${HUB}/todo`, version: '1.5.0' })
    expect(splitVersion(`${HUB}/todo@1.5.0#Todo`)).toBeUndefined()
    expect(splitVersion(`${HUB}/todo@1.5`)).toBeUndefined()
    expect(splitVersion(`${HUB}/todo`)).toBeUndefined()
  })

  it('names the kind of a version as its major range, as a search and a grant take it', () => {
    expect(kindOf(`${HUB}/todo@1.5.0#Todo`)).toBe(`${HUB}/todo@1#Todo`)
    expect(kindOf(`${HUB}/todo/1.5.0#Todo`)).toBe(`${HUB}/todo@1#Todo`)
    expect(kindOf(`${HUB}/todo@0.3.1#Todo`)).toBe(`${HUB}/todo@0#Todo`)
    expect(kindOf(`${HUB}/todo@1#Todo`)).toBe(`${HUB}/todo@1#Todo`)
    expect(kindOf('https://schema.org/Action')).toBe('https://schema.org/Action')
  })

  it('takes two versions of one shape in one major as compatible, in either spelling and either order', () => {
    expect(compatibleWith(`${HUB}/todo@1.3.0#Todo`, `${HUB}/todo/1.5.0#Todo`)).toBe(true)
    expect(compatibleWith(`${HUB}/todo/1.5.0#Todo`, `${HUB}/todo/1.5.1#Todo`)).toBe(true)
    expect(compatibleWith(`${HUB}/todo@1.5.0#Todo`, `${HUB}/todo@2.0.0#Todo`)).toBe(false)
    expect(compatibleWith(`${HUB}/todo@0.3.0#Todo`, `${HUB}/todo@0.4.0#Todo`)).toBe(true)
    expect(compatibleWith(`${HUB}/todo@1.5.0#Todo`, `${HUB}/todo@1.5.0#Status`)).toBe(false)
    expect(compatibleWith(`${HUB}/todo@1.5.0#Todo`, `${HUB}/todos@1.5.0#Todo`)).toBe(false)
  })

  it('takes a range as compatible with the versions in it, on either side', () => {
    expect(compatibleWith(`${HUB}/todo@1#Todo`, `${HUB}/todo/1.5.0#Todo`)).toBe(true)
    expect(compatibleWith(`${HUB}/todo/1.0.0#Todo`, `${HUB}/todo@1#Todo`)).toBe(true)
    expect(compatibleWith(`${HUB}/todo@1.5#Todo`, `${HUB}/todo/1.5.2#Todo`)).toBe(true)
    expect(compatibleWith(`${HUB}/todo@1.5#Todo`, `${HUB}/todo/1.4.0#Todo`)).toBe(false)
    expect(compatibleWith(`${HUB}/todo@1#Todo`, `${HUB}/todo@1.5#Todo`)).toBe(true)
    expect(compatibleWith(`${HUB}/todo@1.4#Todo`, `${HUB}/todo@1.5#Todo`)).toBe(false)
    expect(compatibleWith(`${HUB}/todo@1#Todo`, `${HUB}/todo/2.0.0#Todo`)).toBe(false)
  })

  it('compares an IRI with no version as text', () => {
    expect(compatibleWith('https://schema.org/Action', 'https://schema.org/Action')).toBe(true)
    expect(compatibleWith('https://schema.org/Action', `${HUB}/todo@1#Todo`)).toBe(false)
  })
})
