import type { Person } from '../../server/src/protocol.ts';
import { api } from './api.ts';

/** Names and pictures that people chose for themselves, fetched as they are needed. */
class People {
  #known = new Map<string, Person>();
  #wanted = new Set<string>();
  #timer = 0;
  #listeners = new Set<() => void>();
  #version = 0;

  subscribe = (fn: () => void) => {
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  };
  /** Changes whenever anything does. */
  snapshot = () => this.#version;

  /** null until it is loaded, and for people who don't exist. */
  get(domain: string): Person | null {
    const found = this.#known.get(domain);
    if (!found && /^[^.\s]+(\.[^.\s]+)+$/.test(domain)) {
      this.#known.set(domain, { domain, name: '', photo: null }); // So as to ask only once.
      this.#want(domain);
    }
    return found ?? null;
  }

  put(person: Person) {
    this.#known.set(person.domain, person);
    this.#changed();
  }

  /** We may have missed changes while disconnected. */
  refresh() {
    for (const domain of this.#known.keys()) this.#want(domain);
  }

  reset() {
    this.#known.clear();
    this.#changed();
  }

  #want(domain: string) {
    this.#wanted.add(domain);
    this.#timer ||= window.setTimeout(() => void this.#load(), 30);
  }

  async #load() {
    this.#timer = 0;
    const all = [...this.#wanted];
    this.#wanted.clear();
    for (let i = 0; i < all.length; i += 50) {
      const asked = all.slice(i, i + 50);
      // Without them there is still the domain, so a failure is nothing to bother anyone with.
      const found = await api.people(asked).catch(() => null);
      if (!found) continue;
      for (const domain of asked) this.#known.set(domain, found.find((p) => p.domain === domain) ?? { domain, name: '', photo: null });
    }
    this.#changed();
  }

  #changed() {
    this.#version++;
    for (const fn of [...this.#listeners]) fn();
  }
}

export const people = new People();
