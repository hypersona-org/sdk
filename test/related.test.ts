import { describe, expect, it } from 'vitest'
import { Turns, boundaryOf, partsOf } from '../src/related.js'

const bytes = (text: string) => new TextEncoder().encode(text)
const part = (content: string, length: number | string | undefined = bytes(content).length) =>
  `--b\r\nContent-Location: https://example.org/1\r\n${length === undefined ? '' : `Content-Length: ${length}\r\n`}\r\n${content}\r\n`
const texts = (body: string) => partsOf(bytes(body), 'b').map(each => each.text)

describe('a multipart/related answer', () => {
  it('names its boundary, quoted or not, and no other media type does', () => {
    expect(boundaryOf('multipart/related; type="application/ld+json"; boundary=abc')).toBe('abc')
    expect(boundaryOf('Multipart/Related;boundary="a b"; type="x"')).toBe('a b')
    expect(boundaryOf('multipart/related')).toBeUndefined()
    expect(boundaryOf('multipart/mixed; boundary=abc')).toBeUndefined()
    expect(boundaryOf('multipart/relatedness; boundary=abc')).toBeUndefined()
    expect(boundaryOf('application/ld+json')).toBeUndefined()
  })

  it('reads a part by its length, whatever it holds', () => {
    const tricky = '--b\r\nContent-Length: 3\r\n\r\nabc\r\n--b--\r\n'
    expect(texts(`${part(tricky)}${part('été 🥛')}${part('')}--b--\r\n`)).toEqual([tricky, 'été 🥛', ''])
  })

  it('gives the headers of a part by any case, and keeps a colon in a value', () => {
    const [only] = partsOf(bytes(part('x')), 'b')
    expect(only!.headers.get('content-location')).toBe('https://example.org/1')
  })

  it('keeps what came before a part it cannot read', () => {
    expect(texts(`${part('one')}${part('two, cut off').slice(0, -6)}`)).toEqual(['one'])
    expect(texts(`${part('one')}--b\r\nContent-Location: https://example.org/2\r\n\r\ntwo\r\n--b--\r\n`)).toEqual(['one'])
    expect(texts(`${part('one')}${part('two', '-3')}`)).toEqual(['one'])
    expect(texts(`${part('one')}${part('two', 2)}`)).toEqual(['one'])
    expect(texts(`${part('one')}--b\r\nno header here\r\n\r\ntwo\r\n`)).toEqual(['one'])
    expect(texts(`${part('one')}--b\r\nContent-Length: 3`)).toEqual(['one'])
    expect(texts('')).toEqual([])
  })
})

describe('turns', () => {
  it('runs as many as there are places, and then the lowest order first', async () => {
    const turns = new Turns(2)
    const began: number[] = []
    const ends: (() => void)[] = []
    const work = (order: number) => turns.run(order, () => {
      began.push(order)
      return new Promise<void>(resolve => ends.push(resolve))
    })
    const all = [work(5), work(4), work(3), work(1), work(2)]
    await Promise.resolve()
    expect(began).toEqual([5, 4])
    for (let ended = 0; ended < 5; ended++) {
      ends[ended]!()
      await new Promise(resolve => setTimeout(resolve))
    }
    await Promise.all(all)
    expect(began).toEqual([5, 4, 1, 2, 3])
  })

  it('lets all of them go once it is open', async () => {
    const turns = new Turns(1)
    const began: number[] = []
    const work = (order: number) => turns.run(order, () => {
      began.push(order)
      return new Promise<void>(() => undefined)
    })
    void work(1)
    void work(2)
    void work(3)
    expect(began).toEqual([1])
    turns.open()
    void work(4)
    await new Promise(resolve => setTimeout(resolve))
    expect([...began].sort()).toEqual([1, 2, 3, 4])
  })

  it('gives the place of one that failed to the next', async () => {
    const turns = new Turns(1)
    const failed = turns.run(0, () => Promise.reject(new Error('no')))
    const next = turns.run(1, () => Promise.resolve('yes'))
    await expect(failed).rejects.toThrow('no')
    await expect(next).resolves.toBe('yes')
  })
})
