import { describe, expect, it } from 'vitest'
import { StoredRows } from '../src/stored-rows.js'

describe('StoredRows', () => {
  it('finds the key of the row at an address, also after rows came, moved and left', () => {
    const rows = new StoredRows<{ key: string, resource: string }>()
    rows.set('a', { key: 'a', resource: '/1' })
    expect(rows.keyAt('/1')).toBe('a')
    expect(rows.keyAt('/2')).toBeUndefined()

    rows.set('b', { key: 'b', resource: '/2' })
    expect(rows.keyAt('/2')).toBe('b')
    rows.set('a', { key: 'a', resource: '/3' })
    expect(rows.keyAt('/1')).toBeUndefined()
    expect(rows.keyAt('/3')).toBe('a')

    rows.delete('b')
    expect(rows.keyAt('/2')).toBeUndefined()
    rows.clear()
    expect(rows.keyAt('/3')).toBeUndefined()
  })

  it('reads each row once however many addresses are asked for', () => {
    let reads = 0
    const rows = new StoredRows<{ key: string, resource: string }>()
    for (let n = 0; n < 500; n++) {
      rows.set(`${n}`, { key: `${n}`, get resource() { reads++; return `/${n}` } })
    }
    for (let n = 0; n < 500; n++) expect(rows.keyAt(`/${n}`)).toBe(`${n}`)
    expect(reads).toBe(500)
  })
})
