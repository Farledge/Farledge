/**
 * Small, dependency-free reactive primitives shared by Cordis core services.
 *
 * Keeps `subscribe` / `getSnapshot` / error-isolated notification and
 * per-project bucket lifecycle consistent across services without pulling in
 * an external state library.
 */

export type Listener = () => void

export class SnapshotNotifier {
  private readonly listeners = new Set<Listener>()

  constructor(private readonly scope: string) {}

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        console.error(`[farledge] ${this.scope} listener failed`, error)
      }
    }
  }
}

export class ProjectBuckets<TBucket> {
  private readonly map = new Map<string, TBucket>()

  constructor(private readonly create: (root: string) => TBucket) {}

  get(root: string): TBucket | undefined {
    return this.map.get(root)
  }

  has(root: string): boolean {
    return this.map.has(root)
  }

  ensure(root: string): TBucket {
    let bucket = this.map.get(root)
    if (!bucket) {
      bucket = this.create(root)
      this.map.set(root, bucket)
    }
    return bucket
  }

  delete(root: string): TBucket | undefined {
    const existing = this.map.get(root)
    if (existing !== undefined) this.map.delete(root)
    return existing
  }

  entries(): IterableIterator<[string, TBucket]> {
    return this.map.entries()
  }

  values(): IterableIterator<TBucket> {
    return this.map.values()
  }

  clear(): void {
    this.map.clear()
  }
}
