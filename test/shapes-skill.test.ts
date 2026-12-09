import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runShapes } from '../src/shapes-cli.js'

// Lints the shape skill that ships in the package (THU-774), and builds the package its Turtle blocks write, so an
// agent that follows it writes a package the server accepts.
const skill = readFileSync(new URL('../skills/hypersona-shapes/SKILL.md', import.meta.url), 'utf8')
const [, frontmatter = '', body = ''] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skill) ?? []
const field = (name: string) => new RegExp(`^${name}: (.+)$`, 'm').exec(frontmatter)?.[1] ?? ''
const headings = [...body.matchAll(/^## (.+)$/gm)].map(match => match[1] ?? '')
const anchor = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-')

/**
 * A copy of the file the server test PackagePublishingTest.theShapeSkillWritesAPackageThatPasses checks, in
 * thundr-be/hypersona-app (src/test/resources/skills/pantry-1.0.0.ttl). If the skill's Turtle changes, run this test
 * with WRITE_GOLDEN=1 and copy the file to the server repository in a pull request there, so its test checks the new
 * Turtle too.
 */
const golden = new URL('../fixtures/skills/pantry-1.0.0.ttl', import.meta.url)

describe('skills/hypersona-shapes/SKILL.md', () => {
  it('has the frontmatter the Agent Skills format asks for', () => {
    expect(field('name')).toBe('hypersona-shapes')
    expect(field('description').length).toBeGreaterThan(0)
    expect(field('description').length).toBeLessThanOrEqual(1024)
    expect(field('description')).not.toMatch(/[<>]/)
  })

  it('looks for a shape before it writes one, with numbered steps', () => {
    const numbered = headings.filter(heading => /^\d+\. /.test(heading))
    expect(numbered[0]).toMatch(/^1\. Look for a shape/)
    expect(numbered.map(heading => Number.parseInt(heading, 10))).toEqual(numbered.map((_, index) => index + 1))
  })

  it('links only to sections that exist', () => {
    const anchors = new Set(headings.map(anchor))
    for (const [, target] of body.matchAll(/\]\(#([^)]+)\)/g)) expect(anchors, `#${target}`).toContain(target)
  })

  it('writes a manifest and Turtle that build into the package the server checks', async () => {
    const manifest = /```json\n([\s\S]*?)\n```/.exec(body)?.[1]
    expect(manifest).toBeDefined()
    const parsed = JSON.parse(manifest ?? '{}') as { publish: { files: string[] } }
    const turtle = [...body.matchAll(/```turtle\n([\s\S]*?)\n```/g)].map(match => match[1]).join('\n\n')
    expect(turtle).toContain('skos:example')
    expect(turtle).toContain('hsd:Skill')

    const dir = mkdtempSync(join(tmpdir(), 'shape-skill-'))
    writeFileSync(join(dir, 'hypersona.json'), JSON.stringify({ ...parsed, developer: 'ruben' }))
    for (const file of parsed.publish.files) {
      mkdirSync(join(dir, file, '..'), { recursive: true })
      writeFileSync(join(dir, file), `${turtle}\n`)
    }
    const out = join(dir, 'built.ttl')
    const err: string[] = []
    const code = await runShapes(['shapes', 'build', '--manifest', join(dir, 'hypersona.json'), '--base', 'http://localhost:8080', '--out', out], {
      fetch: () => Promise.reject(new Error('build sends nothing')),
      env: {},
      out: () => {},
      err: line => err.push(line),
    })
    expect(err).toEqual([])
    expect(code).toBe(0)
    const built = readFileSync(out, 'utf8')
    if (process.env['WRITE_GOLDEN']) writeFileSync(golden, built)
    expect(built).toBe(readFileSync(golden, 'utf8'))
  })
})
