import { describe, expect, it } from 'vitest';
import { autoDispositionSlug } from '../src/dialer.js';

const answered = new Date('2026-11-24T15:00:00Z');
const base = { status: 'completed', answeredAt: answered, durationSeconds: 90, raw: {} };

describe('autoDispositionSlug', () => {
  it('rang out, busy, failed, canceled: no answer', () => {
    for (const status of ['no_answer', 'busy', 'failed', 'canceled']) {
      expect(autoDispositionSlug({ ...base, status, answeredAt: null })).toBe('no_answer');
    }
  });
  it('machine verdict, a dropped voicemail or one left inbound: voicemail', () => {
    expect(autoDispositionSlug({ ...base, raw: { amdResult: 'machine_end_beep' } })).toBe('voicemail');
    expect(autoDispositionSlug({ ...base, raw: { vmDropUrl: 'https://x/vm.mp3' } })).toBe('voicemail');
    expect(autoDispositionSlug({ ...base, status: 'no_answer', answeredAt: null, raw: { voicemailLeft: true } })).toBe('voicemail');
  });
  it('a person who hung up at once, or was abandoned: no answer', () => {
    expect(autoDispositionSlug({ ...base, durationSeconds: 4 })).toBe('no_answer');
    expect(autoDispositionSlug({ ...base, raw: { abandoned: true, amdResult: 'human' } })).toBe('no_answer');
  });
  it('a real conversation waits for the transcript', () => {
    expect(autoDispositionSlug({ ...base, raw: { amdResult: 'human' } })).toBeNull();
  });
  it('the transcript verdict wins', () => {
    expect(autoDispositionSlug({ ...base, ai: 'appointment' })).toBe('appointment');
    expect(autoDispositionSlug({ ...base, ai: 'offer' })).toBe('offer_made');
    expect(autoDispositionSlug({ ...base, ai: 'do_not_call' })).toBe('dnc');
    expect(autoDispositionSlug({ ...base, ai: 'no_conversation' })).toBe('no_answer');
  });
});

describe('autoDispositionSlug with the live summary verdict', () => {
  it('uses raw.aiOutcome, the transcript verdict over it, and ignores junk', () => {
    expect(autoDispositionSlug({ ...base, raw: { aiOutcome: 'not_interested' } })).toBe('not_interested');
    expect(autoDispositionSlug({ ...base, raw: { aiOutcome: 'not_interested' }, ai: 'appointment' })).toBe('appointment');
    expect(autoDispositionSlug({ ...base, raw: { aiOutcome: 'bogus' } })).toBeNull();
  });
});
