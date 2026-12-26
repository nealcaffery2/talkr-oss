import { describe, expect, it } from 'vitest';
import { plainSms, smsSegments } from '../src/sequences.js';

describe('plainSms', () => {
  it('turns a markdown deal blast into plain GSM-7', () => {
    const blast =
      '# INVESTMENT OPPORTUNITY\n\n**4682 Bristol Ave, Jacksonville, FL 32208**\n**Asking Price:** $125,000\n' +
      '✔️ 3 Bed / 2 Bath\n✔️ 1,234 Sq Ft\n• Built in 1955';
    const out = plainSms(blast);
    expect(out).toBe(
      'INVESTMENT OPPORTUNITY\n\n4682 Bristol Ave, Jacksonville, FL 32208\nAsking Price: $125,000\n3 Bed / 2 Bath\n1,234 Sq Ft\nBuilt in 1955',
    );
    expect(smsSegments(out).encoding).toBe('gsm7');
  });

  it('maps quotes, dashes, bullets and accents, drops emoji', () => {
    expect(plainSms('I’m Alex — Acme · comps… “fast” 💰 Raúl')).toBe('I\'m Alex, Acme, comps... "fast" Raul');
    expect(plainSms('Señor José, María')).toBe('Señor José, Maria');
  });

  it('leaves plain text alone', () => {
    const t = 'Hey Matt, it\'s Alex with Acme. Try one free: example.com/lp/check';
    expect(plainSms(t)).toBe(t);
  });
});
