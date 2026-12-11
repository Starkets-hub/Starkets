/**
 * The last `capacity` samples of a measurement, for operational figures such as the stream's
 * pass durations: memory stays bounded however long the process runs, and a percentile is
 * computed on demand (a sort of at most `capacity` numbers), never on the hot path.
 */
export class RollingWindow {
  private readonly capacity: number;
  private readonly samples: number[] = [];
  private next = 0;
  private latest: number | null = null;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  add(value: number): void {
    this.latest = value;
    if (this.samples.length < this.capacity) this.samples.push(value);
    else this.samples[this.next] = value;
    this.next = (this.next + 1) % this.capacity;
  }

  /** The newest sample, null before the first. */
  get last(): number | null {
    return this.latest;
  }

  /** Samples held, at most the capacity. */
  get size(): number {
    return this.samples.length;
  }

  /** The nearest-rank `p`th percentile (0 < p <= 100) of the samples held; null when none. */
  percentile(p: number): number | null {
    if (this.samples.length === 0) return null;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
    return sorted[rank - 1] ?? null;
  }
}
