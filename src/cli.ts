import { readFileSync, writeFileSync } from 'node:fs'
import { generateShapeModule } from './typegen.js'

const OPTIONS = ['schema', 'context', 'slug', 'version', 'iri', 'out'] as const
type Args = Record<(typeof OPTIONS)[number], string>

export function parseArgs(argv: string[]): Args {
  const values: Partial<Record<string, string>> = {}
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '')
    if (!key || !(OPTIONS as readonly string[]).includes(key) || argv[i + 1] === undefined) {
      const flags = OPTIONS.map(o => `--${o} <value>`).join(' ')
      throw new Error(`Usage: hypersona-typegen ${flags}`)
    }
    values[key] = argv[i + 1]
  }
  const missing = OPTIONS.filter(option => values[option] === undefined)
  if (missing.length > 0) {
    const names = missing.map(o => `--${o}`).join(', ')
    throw new Error(`Missing ${names}`)
  }
  return values as Args
}

/** Returns the process exit code. */
export function run(argv: string[], report: (message: string) => void = console.error): number {
  try {
    const args = parseArgs(argv)
    writeFileSync(args.out, generateShapeModule({
      schema: JSON.parse(readFileSync(args.schema, 'utf8')) as unknown,
      context: JSON.parse(readFileSync(args.context, 'utf8')) as unknown,
      slug: args.slug,
      version: args.version,
      iri: args.iri,
    }))
    return 0
  }
  catch (error) {
    report(error instanceof Error ? error.message : String(error))
    return 1
  }
}
