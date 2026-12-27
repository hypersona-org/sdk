/**
 * The rows sync holds, by key, which also finds the row stored at an address. The addresses are indexed on the first
 * question after a change, so drawing every row of a board asks once per row and never walks all rows for each of them.
 */
export class StoredRows<E extends { key: string, resource: string }> extends Map<string, E> {
  private byAddress: Map<string, string> | undefined

  /** The key of the row stored at `resource`, if there is one. */
  keyAt(resource: string): string | undefined {
    this.byAddress ??= new Map([...this.values()].map(entry => [entry.resource, entry.key]))
    return this.byAddress.get(resource)
  }

  override set(key: string, entry: E): this {
    this.byAddress = undefined
    return super.set(key, entry)
  }

  override delete(key: string): boolean {
    this.byAddress = undefined
    return super.delete(key)
  }

  override clear(): void {
    this.byAddress = undefined
    super.clear()
  }
}
