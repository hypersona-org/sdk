import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

// packages/hypersona is the plain npm name `hypersona`: one file that runs this SDK's `hypersona` command, so that
// `npx hypersona` works before the SDK is installed. It ships with every SDK version, at the same version.
const root = fileURLToPath(new URL('..', import.meta.url))
const dir = join(root, 'packages', 'hypersona')
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const sdk = read(join(root, 'package.json'))
const plain = read(join(dir, 'package.json'))

describe('the hypersona package', () => {
  it('has the SDK version and depends on exactly it', () => {
    expect(plain.name).toBe('hypersona')
    expect(plain.version).toBe(sdk.version)
    expect(plain.dependencies).toEqual({ [sdk.name]: sdk.version })
  })

  it('is published from this repository, with the SDK licence and support contact', () => {
    expect(plain.repository).toEqual({ ...sdk.repository, directory: 'packages/hypersona' })
    expect(plain.license).toBe(sdk.license)
    expect(plain.bugs).toEqual(sdk.bugs)
    expect(plain.private).toBeUndefined()
    expect(readFileSync(join(dir, 'LICENSE'), 'utf8')).toBe(readFileSync(join(root, 'LICENSE'), 'utf8'))
  })

  it('release-please writes its version and its dependency', () => {
    const config = read(join(root, 'release-please-config.json'))
    expect(config.packages['.']['extra-files']).toEqual([
      { type: 'json', path: 'packages/hypersona/package.json', jsonpath: '$.version' },
      { type: 'json', path: 'packages/hypersona/package.json', jsonpath: `$.dependencies['${sdk.name}']` },
    ])
  })

  it('packs only its command, readme, licence and manifest', () => {
    const [packed] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: dir, encoding: 'utf8' }))
    expect(packed.files.map((file: { path: string }) => file.path).sort()).toEqual(['LICENSE', 'README.md', 'hypersona.js', 'package.json'])
    expect(plain.bin).toEqual({ hypersona: './hypersona.js' })
  })

  describe('installed next to the SDK, as npx installs it', () => {
    // node_modules/hypersona is a copy (its own path decides where the SDK resolves from), the SDK a link to this build.
    const project = mkdtempSync(join(tmpdir(), 'hypersona-npx-'))
    const modules = join(project, 'node_modules')
    mkdirSync(join(modules, '@hypersona-org'), { recursive: true })
    symlinkSync(root, join(modules, sdk.name), 'dir')
    cpSync(dir, join(modules, 'hypersona'), { recursive: true })
    afterAll(() => rmSync(project, { recursive: true, force: true }))

    const run = (bin: string, args: string[]) => {
      const result = spawnSync(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } })
      return { status: result.status, stdout: result.stdout, stderr: result.stderr }
    }
    const viaPlain = (args: string[]) => run(join(modules, 'hypersona', 'hypersona.js'), args)
    const direct = (args: string[]) => run(join(root, sdk.bin.hypersona), args)

    it('runs the SDK command with the same arguments', () => {
      const help = viaPlain(['--help'])
      expect(help.status).toBe(0)
      expect(help.stdout).toContain('search')
      expect(help).toEqual(direct(['--help']))
      expect(viaPlain(['add', '--help'])).toEqual(direct(['add', '--help']))
    })

    it('passes on the exit code of a command that fails', () => {
      const unknown = viaPlain(['no-such-command'])
      expect(unknown.status).not.toBe(0)
      expect(unknown).toEqual(direct(['no-such-command']))
    })
  })
})
