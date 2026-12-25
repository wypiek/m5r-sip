/** Token bucket: allows `burst` at once, refilled at `perSecond`. */
export class Bucket {
  #burst: number;
  #perSecond: number;
  #tokens: number;
  #at = Date.now();

  constructor(burst: number, perSecond: number) {
    this.#burst = burst;
    this.#perSecond = perSecond;
    this.#tokens = burst;
  }

  take() {
    const now = Date.now();
    this.#tokens = Math.min(this.#burst, this.#tokens + ((now - this.#at) / 1000) * this.#perSecond);
    this.#at = now;
    if (this.#tokens < 1) return false;
    this.#tokens--;
    return true;
  }

  get full() {
    return this.#tokens + ((Date.now() - this.#at) / 1000) * this.#perSecond >= this.#burst;
  }
}

/** A bucket per key, e.g. per domain. */
export class Limiter {
  #buckets = new Map<string, Bucket>();
  #burst: number;
  #perSecond: number;

  constructor(burst: number, perSecond: number) {
    this.#burst = burst;
    this.#perSecond = perSecond;
  }

  take(key: string) {
    let bucket = this.#buckets.get(key);
    if (!bucket) this.#buckets.set(key, (bucket = new Bucket(this.#burst, this.#perSecond)));
    return bucket.take();
  }

  prune() {
    for (const [key, bucket] of this.#buckets) if (bucket.full) this.#buckets.delete(key);
  }
}
