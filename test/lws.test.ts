import { describe, expect, it } from 'vitest'
import { Lws, LwsError } from '../src/lws.js'

function responding(body: unknown): typeof fetch {
  return async () => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

describe('LwsError', () => {
  it('reports LwsError rather than Error', () => {
    const error = new LwsError({ status: 401, detail: 'no' })
    expect(error.name).toBe('LwsError')
    expect(String(error)).toBe('LwsError: no')
    expect(error).toBeInstanceOf(Error)
  })
})

describe('storage description', () => {
  it('reads StorageRoot when the server sends type', async () => {
    const lws = new Lws(responding({
      service: [{ type: 'StorageRoot', serviceEndpoint: 'http://storage.example/root' }],
    }))
    await expect(lws.storage('http://storage.example', 'ada')).resolves.toEqual({
      root: 'http://storage.example/root',
      search: undefined,
    })
  })

  it('reads StorageRoot when a fixture sends @type', async () => {
    const lws = new Lws(responding({
      service: [
        { '@type': 'StorageRoot', serviceEndpoint: 'http://storage.example/root' },
        { '@type': 'TypeSearchService', serviceEndpoint: 'http://storage.example/search' },
      ],
    }))
    await expect(lws.storage('http://storage.example', 'ada')).resolves.toEqual({
      root: 'http://storage.example/root',
      search: 'http://storage.example/search',
    })
  })

  it('rejects a description that names no StorageRoot', async () => {
    const lws = new Lws(responding({ service: [] }))
    const failed = lws.storage('http://storage.example', 'ada')
    await expect(failed).rejects.toBeInstanceOf(LwsError)
    await expect(failed).rejects.toThrow('The storage description names no StorageRoot')
  })
})
