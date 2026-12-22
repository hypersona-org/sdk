import { describe, expect, it } from 'vitest'
import { atForm, atHubFile, atShapeHub, choiceNamed, compatibleWith, kindOf, registered, samePackage, sameVersion, servedBy, shapeHubOf, slashForm, splitVersion } from '../src/shape-iri.js'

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

describe('the two addresses of a package (THU-860)', () => {
  const APP = 'https://app.hypersona.org'
  const STAGING = 'https://app.staging.hypersona.org'

  it('names ShapeHub for a Hypersona: its own address on the hosted service, {service}/shapes elsewhere', () => {
    expect(shapeHubOf(APP)).toBe('https://shapehub.org')
    expect(shapeHubOf(STAGING)).toBe('https://staging.shapehub.org')
    expect(shapeHubOf('https://shapehub.org')).toBe('https://shapehub.org')
    expect(shapeHubOf('http://localhost:8080')).toBe('http://localhost:8080/shapes')
  })

  it('maps a ShapeHub address to the one the package is registered under, and leaves any other IRI alone', () => {
    expect(registered('https://shapehub.org/hypersona/todo@1.5.0#Todo')).toBe(`${HUB}/todo@1.5.0#Todo`)
    expect(registered('https://shapehub.org/hypersona/todo/1.5.0/Todo.context.jsonld')).toBe(`${HUB}/todo/1.5.0/Todo.context.jsonld`)
    expect(registered('https://shapehub.org/hypersona/todo')).toBe(`${HUB}/todo`)
    expect(registered('https://shapehub.org/sam/recipes@1#Recipe')).toBe(`${APP}/shapes/sam/recipes@1#Recipe`)
    expect(registered('https://staging.shapehub.org/sam/recipes/0.1.0')).toBe(`${STAGING}/shapes/sam/recipes/0.1.0`)
    expect(registered('http://localhost:8080/shapes/hypersona/todo@1.5.0#Todo')).toBe(`${HUB}/todo@1.5.0#Todo`)
    for (const iri of [`${HUB}/todo@1.5.0#Todo`, `${APP}/shapes/sam/recipes/1.0.0#Recipe`, 'https://schema.org/Action', 'https://shapehub.org/',
      'https://shapehub.org/todo', 'https://shapehub.org/Sam/recipes', 'https://shapehub.org.evil.example/hypersona/todo@1.5.0#Todo',
      'http://localhost:8080/shapes/hypersonas/todo']) {
      expect(registered(iri)).toBe(iri)
    }
  })

  it('names a registered package at ShapeHub, for the service it is registered on', () => {
    expect(atShapeHub(`${HUB}/todo@1.5.0#Todo`)).toBe('https://shapehub.org/hypersona/todo@1.5.0#Todo')
    expect(atShapeHub(`${HUB}/todo/1.5.0#Todo`, STAGING)).toBe('https://staging.shapehub.org/hypersona/todo/1.5.0#Todo')
    expect(atShapeHub(`${APP}/shapes/sam/recipes@1.0.0#Recipe`)).toBe('https://shapehub.org/sam/recipes@1.0.0#Recipe')
    expect(atShapeHub('https://shapehub.org/sam/recipes@1.0.0#Recipe')).toBe('https://shapehub.org/sam/recipes@1.0.0#Recipe')
    // Another service's packages are not this ShapeHub's, and a term of the data is never an address of a package.
    expect(atShapeHub(`${STAGING}/shapes/sam/recipes@1.0.0#Recipe`)).toBe(`${STAGING}/shapes/sam/recipes@1.0.0#Recipe`)
    expect(atShapeHub('https://schema.org/name')).toBe('https://schema.org/name')
  })

  it('names where a service serves a file of a version, whichever address the file was named at', () => {
    expect(servedBy('https://shapehub.org/hypersona/todo/1.5.0/Todo.context.jsonld', APP)).toBe(`${APP}/shapes/todo/1.5.0/Todo.context.jsonld`)
    expect(servedBy(`${HUB}/todo@1.5.0/Todo.context.jsonld`, STAGING)).toBe(`${STAGING}/shapes/todo@1.5.0/Todo.context.jsonld`)
    expect(servedBy('https://shapehub.org/sam/recipes/1.0.0/Recipe.context.jsonld', APP)).toBe(`${APP}/shapes/sam/recipes/1.0.0/Recipe.context.jsonld`)
    expect(servedBy(`${APP}/shapes/todo/1.5.0/Todo.context.jsonld`, APP)).toBe(`${APP}/shapes/todo/1.5.0/Todo.context.jsonld`)
    expect(servedBy('https://elsewhere.example/context.jsonld', APP)).toBe('https://elsewhere.example/context.jsonld')
  })

  it('names a file ShapeHub lists at its own address with the version after @, for a document to write', () => {
    expect(atHubFile('https://shapehub.org/hypersona/todo/1.5.0/Todo.context.jsonld', APP)).toBe('https://shapehub.org/hypersona/todo@1.5.0/Todo.context.jsonld')
    expect(atHubFile('https://shapehub.org/hypersona/todo@1.5.0/Todo.context.jsonld', APP)).toBe('https://shapehub.org/hypersona/todo@1.5.0/Todo.context.jsonld')
    expect(atHubFile('https://staging.shapehub.org/sam/recipes/0.1.0/Recipe.context.jsonld', STAGING)).toBe('https://staging.shapehub.org/sam/recipes@0.1.0/Recipe.context.jsonld')
    // Listed anywhere else, the file is named as it is listed: under the Hypersona's own address, on another
    // Hypersona's ShapeHub, on a local server, or at an address that is no file of a version.
    for (const [address, service] of [
      [`${APP}/shapes/todo/1.5.0/Todo.context.jsonld`, APP],
      ['https://staging.shapehub.org/hypersona/todo/1.5.0/Todo.context.jsonld', APP],
      ['http://localhost:8080/shapes/hypersona/todo/1.5.0/Todo.context.jsonld', 'http://localhost:8080'],
      ['https://shapehub.org/hypersona/todo/1.5/Todo.context.jsonld', APP],
      ['https://shapehub.org/hypersona/todo/1.5.0/a/Todo.context.jsonld', APP],
      ['https://shapehub.org/hypersona/todo@1.5.0#Todo', APP],
      ['https://shapehub.org.evil.example/hypersona/todo/1.5.0/Todo.context.jsonld', APP],
    ] as const) {
      expect(atHubFile(address, service)).toBeUndefined()
    }
  })

  it('takes both addresses of a package as one package, one version and one kind', () => {
    expect(samePackage('https://shapehub.org/hypersona/todo', `${HUB}/todo`)).toBe(true)
    expect(samePackage('https://shapehub.org/sam/recipes', `${APP}/shapes/sam/recipes`)).toBe(true)
    expect(samePackage('https://shapehub.org/sam/recipes', `${STAGING}/shapes/sam/recipes`)).toBe(false)
    expect(samePackage('https://shapehub.org/sam/todo', `${HUB}/todo`)).toBe(false)
    expect(sameVersion('https://shapehub.org/hypersona/todo@1.5.0#Todo', `${HUB}/todo/1.5.0#Todo`)).toBe(true)
    expect(sameVersion('https://shapehub.org/hypersona/todo@1.5.0#Todo', `${HUB}/todo/1.5.1#Todo`)).toBe(false)
    expect(compatibleWith('https://shapehub.org/hypersona/todo@1#Todo', `${HUB}/todo/1.5.0#Todo`)).toBe(true)
    expect(compatibleWith('https://shapehub.org/hypersona/todo@1.5.0#Todo', `${HUB}/todo@1.2.0#Todo`)).toBe(true)
    expect(compatibleWith('https://shapehub.org/hypersona/todo@2.0.0#Todo', `${HUB}/todo@1.2.0#Todo`)).toBe(false)
    expect(compatibleWith('https://shapehub.org/sam/todo@1.5.0#Todo', `${HUB}/todo@1.5.0#Todo`)).toBe(false)
  })
})

describe('a choice whose address moved with the version of its package', () => {
  const GARDEN = 'https://shapehub.org/noor/garden'
  const values = { shade: `${GARDEN}/1.1.0#Sun-shade`, sun: `${GARDEN}/1.1.0#Sun-sun` }

  it('is the same choice in another version of the same major, in either spelling and at either address', () => {
    expect(choiceNamed(values, `${GARDEN}/1.1.0#Sun-shade`)).toBe('shade')
    expect(choiceNamed(values, `${GARDEN}/1.0.0#Sun-shade`)).toBe('shade')
    expect(choiceNamed(values, `${GARDEN}@1.2.0#Sun-shade`)).toBe('shade')
    expect(choiceNamed(values, 'https://app.hypersona.org/shapes/noor/garden/1.0.0#Sun-shade')).toBe('shade')
  })

  it('is the same choice under the package without a version, whichever side holds that', () => {
    expect(choiceNamed(values, `${GARDEN}#Sun-shade`)).toBe('shade')
    expect(choiceNamed({ shade: `${GARDEN}#Sun-shade` }, `${GARDEN}/1.0.0#Sun-shade`)).toBe('shade')
  })

  it('is not the choice of another major, package, name or range, nor a plain address that only looks alike', () => {
    for (const other of [`${GARDEN}/2.0.0#Sun-shade`, 'https://shapehub.org/sam/garden/1.0.0#Sun-shade', `${GARDEN}/1.0.0#Sun-rain`, `${GARDEN}@1#Sun-shade`, `${GARDEN}/1.0.0`, `${GARDEN}/1.0.0#`, 'shade', '']) {
      expect(choiceNamed(values, other), other).toBeUndefined()
    }
    expect(choiceNamed({ Done: 'https://example.org/one#Done' }, 'https://example.org/two#Done')).toBeUndefined()
  })

  it('takes the exact address first', () => {
    expect(choiceNamed({ old: `${GARDEN}/1.0.0#Sun-shade`, now: `${GARDEN}/1.1.0#Sun-shade` }, `${GARDEN}/1.1.0#Sun-shade`)).toBe('now')
  })
})
