// The hypersona CLI's help: one entry per command, so `hypersona help <command>` and a wrong use of one command show
// that command alone, with the docs page that explains it. USAGE joins them all.

interface Command {
  name: string
  usage: string
  help: string
  /** The developer docs page, under https://developer.hypersona.org/. */
  docs: string
}

const SERVICE = `It reads the service from --base, HYPERSONA_BASE_URL or "service" in the
manifest, default https://app.hypersona.org.`

const CREDENTIAL = `It reads the service address from --base or HYPERSONA_BASE_URL, default
https://app.hypersona.org, and the publish key from HYPERSONA_PUBLISH_TOKEN. You
make a key at /admin/developer/publish-keys on that address.`

export const COMMANDS: readonly Command[] = [
  {
    name: 'init',
    usage: 'hypersona init [--publish <package>] [--developer <name>] [--base <url>] [--manifest <file>]',
    help: `init writes hypersona.json, and with --publish a package of your own with one
shape to start from. It never overwrites a file. Run in a terminal with no flags,
it asks whether you publish a package and under which developer name; in CI,
in a pipe, with --json or --plain it never asks.`,
    docs: 'start/quickstart/',
  },
  {
    name: 'search',
    usage: 'hypersona search [<words>...] [--base <url>] [--limit <n>]',
    help: `search lists the packages ShapeHub lists for everyone whose name, title,
description or kinds match every word, with each package's newest version and
its kinds. Without words it lists them all. ${SERVICE}`,
    docs: 'apps/read-and-write/',
  },
  {
    name: 'add',
    usage: 'hypersona add <package>[@<version>] [<Kind>...] [--as <name>] [--exact] [--manifest <file>] [--base <url>] [--no-pull]',
    help: `add puts a package under "dependencies" in hypersona.json (it writes the file
when there is none), its kinds under "generate", and then pulls their bindings.
<package> is a name, such as todo, a developer's package, such as acme/recipes,
or the address of one version or one kind. A name is written as the package's
address and a range of versions, as npm reads it: the one given after @ (1.4.0,
^1.4, ~1.4.2, 1.x), or ^ and the newest version. --exact writes the newest
version that matches as one version. hypersona.lock.json pins the version each
range resolved to; commit it. An address is written as that exact address, also
for a draft. Name kinds to add only those; without, every kind of the package is
added, except kinds of file, which you read and write with fileCollection.
Adding a package again changes its range. ${SERVICE}`,
    docs: 'apps/read-and-write/',
  },
  {
    name: 'update',
    usage: 'hypersona update [<name>[@<version>]...] [--manifest <file>] [--base <url>] [--no-pull]',
    help: `update resolves each range, or the ones named, again to the newest version the
range takes, and pulls again. <name>@<version> sets a new range first, and turns
a dependency pinned to one address into a range; such a dependency is otherwise
kept. Moving to another major version means other kinds for consent, and says so.
${SERVICE}`,
    docs: 'shapes/versions/',
  },
  {
    name: 'pull',
    usage: 'hypersona pull [--manifest <file>] [--developer <name>] [--base <url>] [--check]',
    help: `pull writes a typed binding for each kind under "generate", from the JSON Schema
and JSON-LD context ShapeHub serves, sending no credential, at the versions
hypersona.lock.json pins (it pins a range that is not pinned yet). With --check
it writes nothing and exits 1 when a binding is not what ShapeHub serves or a
range is not pinned. A package of your own has bindings once it is saved with
publish --draft. ${SERVICE}`,
    docs: 'apps/read-and-write/',
  },
  {
    name: 'check',
    usage: 'hypersona check [<file>] [--manifest <file>] [--base <url>] [--draft]',
    help: `check sends the package to the service, which says whether it is fine and what
changed against the version before, and stores nothing. Without <file>, it
builds the package under "publish" in hypersona.json (or --manifest): its files
with relative IRIs resolved against the version's address, under the developer
name of the credential. ${CREDENTIAL}`,
    docs: 'shapes/publish/',
  },
  {
    name: 'publish',
    usage: 'hypersona publish [<file>] [--manifest <file>] [--base <url>] [--draft]',
    help: `publish --draft saves the package as a draft at the address of its version. Only
your own account can use a draft, and publishing it again replaces it. publish
without --draft publishes at once, and fixes a draft that is at that version
with the package it sends. It builds the package as check does. ${CREDENTIAL}`,
    docs: 'shapes/publish/',
  },
  {
    name: 'release',
    usage: 'hypersona release [--manifest <file>] [--package <name> --version <version>] [--base <url>]',
    help: `release fixes the draft as the published version, which never changes: the
package and version under "publish" in the manifest, or --package and --version.
${CREDENTIAL}`,
    docs: 'shapes/versions/',
  },
  {
    name: 'status',
    usage: 'hypersona status [--manifest <file>] [--package <name> --version <version>] [--base <url>]',
    help: `status says whether that version is a draft or published, and whether Hypersona
reviewed it, and gives the release command for a draft. It reads the same
package and version as release, and the same credential, to know your developer
name. The package page under Your shapes in Hypersona shows the same, with a
Release button.`,
    docs: 'shapes/versions/',
  },
  {
    name: 'build',
    usage: 'hypersona build [--manifest <file>] [--developer <name>] [--base <url>] [--out <file>]',
    help: 'build writes the package under "publish" as Turtle (to --out, or prints it) without sending it.',
    docs: 'shapes/first-package/',
  },
]

const OUTPUT = `Every command takes these flags:
  --json      print one JSON object, also when it fails
  --plain     no badges, spinner or questions, as in CI
  --no-color  no colour (NO_COLOR does the same)
  --quiet     print only what went wrong

The exit code is 0 when fine, 1 when refused or failed, 2 on wrong usage.
In a terminal the output has colour, a spinner while it waits and a link to the
docs; in CI, in a pipe or for a coding agent it is plain and the same words.`

export const USAGE = `Usage:
${COMMANDS.map((command) => '  ' + command.usage).join('\n')}

${OUTPUT}

${COMMANDS.map((command) => command.help).join('\n\n')}

Run hypersona help <command> for one command. The older spelling
hypersona shapes <command> still works.`

export const command = (name: string | undefined) => COMMANDS.find((found) => found.name === name)

/** The help of one command: how to call it and what it does. */
export function commandHelp(name: string): string | undefined {
  const found = command(name)
  return found && `Usage: ${found.usage}\n\n${found.help}`
}

/** The command a mistyped one most likely meant, or undefined when none is close. */
export function suggest(typed: string): string | undefined {
  let best: { name: string, distance: number } | undefined
  for (const { name } of COMMANDS) {
    const distance = editDistance(typed.toLowerCase(), name)
    if (!best || distance < best.distance) best = { name, distance }
  }
  return best && best.distance <= Math.max(1, Math.floor(best.name.length / 3)) ? best.name : undefined
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    previous = current
  }
  return previous[b.length]!
}
