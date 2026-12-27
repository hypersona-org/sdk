/** Web Locks as a browser grants them: a lock is held until its callback's promise settles, and waiters queue. */
export function webLocks() {
  const held = new Set<string>()
  const waiting = new Map<string, Array<() => void>>()
  const locks = {
    request: async (name: string, ...rest: unknown[]) => {
      const callback = rest.at(-1) as (lock: unknown) => unknown
      const options = (rest.length > 1 ? rest[0] : {}) as { ifAvailable?: boolean, signal?: AbortSignal }
      // A browser answers a request in a later task, never in the call.
      await new Promise(resolve => setTimeout(resolve, 0))
      if (held.has(name)) {
        if (options.ifAvailable === true) return callback(null)
        await new Promise<void>((granted, refused) => {
          const queue = waiting.get(name) ?? []
          waiting.set(name, queue)
          queue.push(granted)
          options.signal?.addEventListener('abort', () => {
            const place = queue.indexOf(granted)
            // Once the lock is granted, the signal does nothing.
            if (place === -1) return
            queue.splice(place, 1)
            refused(new DOMException('withdrawn', 'AbortError'))
          })
        })
      }
      held.add(name)
      try {
        return await callback({ name })
      }
      finally {
        const next = waiting.get(name)?.shift()
        if (next === undefined) held.delete(name)
        else next()
      }
    },
  }
  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true })
  return { waiting }
}
