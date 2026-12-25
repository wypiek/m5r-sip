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
