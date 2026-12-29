import { describe, expect, it } from 'vitest';
import { describeRateLimit } from '../src/llm/rate-limit.js';

const KEY = 'fake-key-for-tests';
const read = (error: unknown, header: string | null = null) =>
  describeRateLimit(JSON.stringify({ error }), header, KEY);
const quota = (quotaId: string) => ({
  '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
  violations: [{ quotaId }],
});

describe('reading a Gemini 429 answer', () => {
  it.each<[string, unknown, string]>([
    ['the per-minute code', { code: 'rate_limit_exceeded' }, 'temporary'],
    ['the short-period code', { code: 'too_many_requests' }, 'temporary'],
    ['the daily code', { code: 'quota_exceeded' }, 'daily'],
    ['a per-minute quota name', { code: 429, details: [quota('RequestsPerMinutePerProject')] }, 'temporary'],
    ['a daily quota name', { code: 429, details: [quota('RequestsPerDayPerProject')] }, 'daily'],
    ['both, where daily wins', { code: 429, details: [quota('PerMinute'), quota('PerDay')] }, 'daily'],
    ['a code that disagrees', { code: 'rate_limit_exceeded', details: [quota('PerDay')] }, 'daily'],
    ['only a general status', { code: 429, status: 'RESOURCE_EXHAUSTED' }, 'unknown'],
    ['an unknown code', { code: 'something_new' }, 'unknown'],
    ['a message without a code', { message: 'daily quota' }, 'unknown'],
  ])('recognises %s', (_name, error, limit) => {
    expect(read(error).limit).toBe(limit);
  });

  it.each<[string, unknown, string | null, number | null]>([
    ['RetryInfo', { details: [{ retryDelay: '34.5s' }] }, '99', 34_500],
    ['the header', { message: 'Wait.' }, '20', 20_000],
    ['the message', { message: 'Please retry in 12.25s.' }, null, 12_250],
    ['nothing', { message: 'Wait.' }, null, null],
    ['an unreadable delay', { details: [{ retryDelay: 'soon' }] }, '-5', null],
  ])('takes the delay from %s', (_name, error, header, expected) => {
    expect(read(error, header).retryAfterMs).toBe(expected);
  });

  it.each(['', '<html>', 'null', '[]', '{"error":"text"}', '{"error":{"message":5,"details":7}}'])(
    'never fails or guesses on the body %j',
    (body) => {
      expect(describeRateLimit(body, null, KEY)).toEqual({
        limit: 'unknown',
        providerCode: null,
        providerMessage: null,
        retryAfterMs: null,
      });
    },
  );

  it('removes keys, project numbers and addresses, but keeps the useful numbers', () => {
    const { providerMessage } = read({
      code: 'rate_limit_exceeded',
      message:
        `Quota exceeded for project 123456789012, projects/my-project and key ${KEY} or AIzaSyExample_1-2.\n` +
        'Consumer 987654321098. ' +
        'Ask me@example.com or see https://example.com/a?b=c. ' +
        'Limit: 15 requests, 250000 tokens per project per day.',
    });
    expect(providerMessage).toContain('Limit: 15 requests, 250000 tokens per project per day.');
    for (const part of ['123456789012', '987654321098', 'my-project', KEY, 'AIza', 'example.com', '\n']) {
      expect(providerMessage).not.toContain(part);
    }
    expect(read({ message: 'word '.repeat(1_000) }).providerMessage).toHaveLength(300);
  });

  it.each([
    'Limit reached for project my-shop.',
    'Limit reached for project "myshop" today.',
    'Limit reached for project myshop today.',
    'Limit reached for project has-shop today.',
    'project_id: my-shop',
    'projectId=myshop',
    '{"project_id": "myshop"}',
    "consumer 'projects/my-shop'",
    'gcp_project: my-shop',
    'project example.com:my-shop',
  ])('removes the project name from %j', (message) => {
    const { providerMessage } = read({ message });
    expect(providerMessage).toContain('project [removed]');
    expect(providerMessage).not.toMatch(/shop|example/);
  });

  it.each([
    'Limit: 15 requests per project per day.',
    'Your project has exceeded its quota.',
    'The project quota is used up. Enable billing on your project.',
    'Limits apply per project, not per key.',
  ])('keeps the ordinary text %j', (message) => {
    expect(read({ message }).providerMessage).toBe(message);
  });

  it('removes control and invisible characters', () => {
    const { providerMessage } = read({ message: `Slow\u001b[31m down\u0007\u202e, key fake-\u200bkey-for-tests` });
    expect(providerMessage).toBe('Slow[31m down, key [removed]');
  });

  it('shortens a long message first, without leaving half a key', () => {
    // Without the limit, this takes minutes.
    const startedAt = performance.now();
    expect(read({ message: 'x'.repeat(500_000) }).providerMessage).toBeNull();
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    // The cut falls inside the key, and the link before it shrinks to one word.
    const link = `https://example.com/${'a'.repeat(1_969)}`;
    expect(read({ message: `${link} ${KEY}` }).providerMessage).toBe('[link]');
  });

  it.each([`<script>${KEY}`, KEY, 'AIzaSyExampleExample', 'AQ.example', 'my-shop', '123456789012', 'a'.repeat(65)])(
    'ignores the code %j, which does not look like one of Google\'s',
    (code) => {
      expect(read({ code }).providerCode).toBeNull();
      expect(read({ code, status: 'RESOURCE_EXHAUSTED' }).providerCode).toBe('RESOURCE_EXHAUSTED');
    },
  );

  it('ignores a code that contains the key, even if it looks like a code', () => {
    const body = JSON.stringify({ error: { code: 'quota_plainkey' } });
    expect(describeRateLimit(body, null, 'plainkey').providerCode).toBeNull();
  });
});
