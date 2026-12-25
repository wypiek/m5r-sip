import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';

export const RECORD_PREFIX = '_m5r.';
export const recordName = (domain: string) => RECORD_PREFIX + domain;
export const recordValue = (token: string) => `m5r-verify=${token}`;

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Turn what a person typed into a canonical domain, or null if it isn't one.
 * International names come out as punycode (xn--…) on purpose: it is what DNS
 * uses, and it stops look-alike letters from passing as someone else's domain.
 */
export function normalizeDomain(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 300) return null;
  const host = input.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
  if (!host || /[\s:@_%\\]/.test(host)) return null;
  const ascii = domainToASCII(host);
  if (!ascii || isIP(ascii) || recordName(ascii).length > 253) return null;
  const labels = ascii.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  if (/^\d+$/.test(labels.at(-1)!)) return null;
  return ascii;
}
