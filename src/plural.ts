/**
 * The English plural of a kind's name: "Memories" for "Memory", "Boxes" for "Box", "People" for "Person". It is the
 * server's rule (`KindPlural`), which titles a kind's home folder, so the SDK names a folder it makes the same way.
 */
export function kindPlural(noun: string): string {
  if (noun.trim() === '') return noun
  const lower = noun.toLowerCase()
  if (lower.endsWith('person')) {
    const start = noun.length - 'person'.length
    return noun.slice(0, start) + (noun[start] === 'P' ? 'People' : 'people')
  }
  if (/[^aeiou]y$/i.test(noun)) return `${noun.slice(0, -1)}ies`
  return /(?:s|x|z|ch|sh)$/i.test(noun) ? `${noun}es` : `${noun}s`
}

/**
 * The titles a folder this app made before may have: the one the app names, else the plural and the SDK 0.1.0 title,
 * the name plus `s`. The first is the title of a folder made now.
 */
export function folderTitles(name: string, own: string | undefined): string[] {
  return own !== undefined ? [own] : [...new Set([kindPlural(name), `${name}s`])]
}
