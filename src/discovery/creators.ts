const DAY = 24 * 60 * 60_000;

/** Counts launches per creator wallet in a rolling 24h window. Serial launchers are a strong rug signal. */
export class CreatorRegistry {
  private launches = new Map<string, number[]>();
  readonly startedAt = Date.now();

  record(creator: string, at: number) {
    const arr = this.launches.get(creator) ?? [];
    arr.push(at);
    this.launches.set(creator, arr);
  }

  launchesLast24h(creator: string, now = Date.now()): number {
    const arr = this.launches.get(creator);
    if (!arr) return 0;
    const recent = arr.filter((t) => now - t < DAY);
    if (recent.length !== arr.length) this.launches.set(creator, recent);
    return recent.length;
  }

  /** How much of the 24h window we've actually observed (counts are a lower bound until this hits 24h). */
  observedHours(now = Date.now()) {
    return Math.min(24, (now - this.startedAt) / 3_600_000);
  }

  prune(now = Date.now()) {
    for (const [c, arr] of this.launches) {
      const recent = arr.filter((t) => now - t < DAY);
      if (recent.length) this.launches.set(c, recent); else this.launches.delete(c);
    }
  }

  get size() { return this.launches.size; }
}
