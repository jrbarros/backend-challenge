// Latency samples with exact percentiles: every sample is kept and the answer is the nearest-rank one, so the tail is the tail and not an estimate.
export class Histogram {
  private samples = new Float64Array(1024);
  private n = 0;
  private sorted = true;

  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0)
      throw new RangeError(
        `a latency is a finite number of milliseconds, 0 or more (got ${ms})`,
      );
    if (this.n === this.samples.length) {
      const bigger = new Float64Array(this.samples.length * 2);
      bigger.set(this.samples);
      this.samples = bigger;
    }
    this.samples[this.n++] = ms;
    this.sorted = false;
  }

  get count(): number {
    return this.n;
  }

  get max(): number {
    return this.percentile(100);
  }

  // The ceil(p/100 x n)-th smallest sample; NaN when there is none. The rank is computed in thousandths of a percent, in integers:
  // 0.07 x 100 is 7.000000000000001 in floating point and would round up to the 8th.
  percentile(p: number): number {
    if (this.n === 0) return Number.NaN;
    if (!this.sorted) {
      this.samples.subarray(0, this.n).sort();
      this.sorted = true;
    }
    const rank = Math.ceil((Math.round(p * 1000) * this.n) / 100_000);
    return this.samples[Math.min(this.n, Math.max(1, rank)) - 1]!;
  }

  merge(other: Histogram): void {
    const count = other.n; // merging a histogram into itself must stop
    for (let i = 0; i < count; i++) this.record(other.samples[i]!);
  }
}
