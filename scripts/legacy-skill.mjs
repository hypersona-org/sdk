// Copies the app skill, skills/hypersona/, to skill/ in the packed package. Until 0.2.0 the skill lived at skill/, and
// prompts and pages that name node_modules/@hypersona-org/sdk/skill/SKILL.md keep working. `npx skills sync` reads
// skills/{name}/ only, so the copy does not show up twice. skill/ is made at pack time and never committed.
import { cp, rm } from 'node:fs/promises'

const from = new URL('../skills/hypersona/', import.meta.url)
const to = new URL('../skill/', import.meta.url)
await rm(to, { recursive: true, force: true })
await cp(from, to, { recursive: true })
