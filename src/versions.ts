// Versions and ranges of shape packages, read as npm reads them.

export type Version = [number, number, number]

export function parseVersion(text: unknown): Version | undefined {
  const match = typeof text === 'string' ? /^(\d+)\.(\d+)\.(\d+)$/.exec(text) : null
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

export function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

/**
 * Which versions a range takes, as npm reads it: `1.4.0` exactly; `1.4` or `1.4.x` any patch; `1` or `1.x` any minor;
 * `^1.4` the same major from 1.4.0 on (for 0.x the same minor); `~1.4.2` the same minor from 1.4.2 on; `latest`, `*`
 * or nothing any version. Undefined when the text is not a range this reads.
 */
export function matcher(range: string): ((version: Version) => boolean) | undefined {
  const text = range.trim()
  if (text === '' || text === 'latest' || text === '*' || text === 'x') return () => true
  const match = /^([\^~]?)(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/.exec(text)
  if (!match) return undefined
  const [, operator, majorText, minorText, patchText] = match
  const given = (part: string | undefined) => (part === undefined || part === 'x' || part === '*' ? undefined : Number(part))
  const major = Number(majorText)
  const minor = given(minorText)
  const patch = given(patchText)
  if (minor === undefined && patch !== undefined) return undefined
  const floor: Version = [major, minor ?? 0, patch ?? 0]
  let ceiling: Version
  if (operator === '^') {
    if (major > 0 || minor === undefined) ceiling = [major + 1, 0, 0]
    else if (minor > 0 || patch === undefined) ceiling = [0, minor + 1, 0]
    else ceiling = [0, 0, (patch ?? 0) + 1]
  }
  else if (operator === '~' || patch === undefined) {
    ceiling = minor === undefined ? [major + 1, 0, 0] : [major, minor + 1, 0]
  }
  else {
    ceiling = [major, minor!, patch + 1]
  }
  return (version) => compare(version, floor) >= 0 && compare(version, ceiling) < 0
}
