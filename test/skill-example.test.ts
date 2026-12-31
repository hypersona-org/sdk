import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { bindingProblems, exampleProblems, namedVersions, newestTodo, NEWEST_TODO } from '../scripts/skill-example.mjs'

const skill = readFileSync(new URL('../skills/hypersona/SKILL.md', import.meta.url), 'utf8')

function redirect(status: number, location?: string): typeof fetch {
  return async (address: string | URL | Request, init?: RequestInit) => {
    expect(String(address)).toBe(NEWEST_TODO)
    expect(init?.redirect).toBe('manual')
    return new Response(null, { status, headers: location ? { location } : {} })
  }
}

describe('the skill worked example check (THU-946)', () => {
  it('finds every place the example names the version it picks', () => {
    const places = new Set(namedVersions(skill).map(entry => entry.place))
    expect(places).toEqual(
      new Set(['the version range search lists', 'the pick', 'a shape IRI', 'the manifest range']),
    )
  })

  it('passes when the example names the newest version everywhere', () => {
    const newest = namedVersions(skill)[0]?.version ?? ''
    expect(exampleProblems(skill, newest)).toEqual([])
  })

  it('names each place that is behind a newer catalog version', () => {
    const problems = exampleProblems(skill, '9.9.9')
    expect(problems.length).toBe(namedVersions(skill).length)
    expect(problems[0]).toMatch(/names todo \d+\.\d+\.\d+ in .*; ShapeHub's newest is 9\.9\.9/)
  })

  it('finds the shipped to-do binding at the version the example picks, and says when it is behind', () => {
    const binding = readFileSync(new URL('../src/generated/todo.ts', import.meta.url), 'utf8')
    expect(bindingProblems(binding, namedVersions(skill)[0]?.version ?? '')).toEqual([])
    expect(bindingProblems(binding, '9.9.9')).toEqual([expect.stringMatching(/todo\.ts is of .*#Todo; ShapeHub's newest is .*todo@9\.9\.9#Todo/)])
    expect(bindingProblems('', '9.9.9')).toHaveLength(1)
  })

  it('fails when the example can no longer be found', () => {
    expect(exampleProblems('no example here', '1.5.0')).toEqual([
      'the worked example names no todo version: the check no longer finds it',
    ])
  })

  it('reads the newest version from the redirect of the 1.x range', async () => {
    await expect(newestTodo(redirect(302, 'https://shapehub.org/hypersona/todo@1.6.2'))).resolves.toBe('1.6.2')
  })

  it('gives up when ShapeHub does not answer in time', async () => {
    const asked: RequestInit[] = []
    const hangs = ((_url: string, init: RequestInit) => {
      asked.push(init)
      return new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    }) as unknown as typeof fetch
    await expect(newestTodo(hangs, 20)).rejects.toThrow(/timed out|aborted/i)
    expect(asked[0]?.redirect).toBe('manual')
  })

  it('refuses an answer that is no redirect to a todo version', async () => {
    await expect(newestTodo(redirect(404))).rejects.toThrow(/answered 404 to nowhere/)
    await expect(newestTodo(redirect(302, 'https://shapehub.org/hypersona/notes@1.2.0'))).rejects.toThrow(
      /not a todo version/,
    )
  })
})
