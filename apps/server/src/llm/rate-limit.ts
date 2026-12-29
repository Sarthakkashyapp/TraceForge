import { z } from 'zod';

/** What Google told us about a refused request (HTTP 429). Safe to log and show. */
export interface RateLimitInfo {
  /** "unknown" when the answer does not say which limit was reached. */
  limit: 'temporary' | 'daily' | 'unknown';
  /** Google's own code, such as "rate_limit_exceeded". */
  providerCode: string | null;
  /** Google's message, shortened, with keys, project names and numbers, and addresses removed. */
  providerMessage: string | null;
  /** How long Google asked us to wait. */
  retryAfterMs: number | null;
}

/** Codes from Google's Interactions API error page, checked on 29 December 2026. */
const LIMIT_BY_CODE: Record<string, RateLimitInfo['limit']> = {
  rate_limit_exceeded: 'temporary',
  too_many_requests: 'temporary',
  quota_exceeded: 'daily',
};

/**
 * The Interactions API documents only code and message. The other fields belong to Google's
 * general error format, so they are used when present and never required.
 */
const errorBodySchema = z.object({
  error: z.object({
    code: z.unknown().optional(),
    status: z.unknown().optional(),
    message: z.string().optional().catch(undefined),
    details: z.array(z.record(z.string(), z.unknown())).catch([]).default([]),
  }),
});

const MAX_MESSAGE_LENGTH = 300;
/** Some patterns below are slow on long text, so only this much is cleaned. */
const MAX_CLEANED_LENGTH = 2_000;

/** Google's codes look like "quota_exceeded" or "RESOURCE_EXHAUSTED". Keys and IDs do not. */
const PROVIDER_CODE = /^(?:[a-z]+(?:_[a-z]+)*|[A-Z]+(?:_[A-Z]+)*)$/;

const PROJECT = String.raw`(?<![a-z])project(?:[ _-]?(?:id|name|number))?`;
const PROJECT_NAME = String.raw`[\w-]+(?:[.:][\w-]+)*`;
/** Words that follow "project" in normal text. Any other word is treated as a name. */
const NOT_A_NAME =
  '(?:per|has|have|is|was|and|or|in|on|for|to|of|at|by|with|the|this|quota|quotas|limit|limits|tier|level|exceeded)';
const LABELLED_PROJECT = new RegExp(`${PROJECT}["'\`]?\\s*[:=]\\s*["'\`]?${PROJECT_NAME}`, 'gi');
const NAMED_PROJECT = new RegExp(
  `${PROJECT}\\s+["'\`(]?(?!${NOT_A_NAME}\\b(?!-))${PROJECT_NAME}`,
  'gi',
);

/** Cuts at a space, so half a key cannot be left behind where its pattern no longer matches. */
function shorten(text: string): string {
  if (text.length <= MAX_CLEANED_LENGTH) return text;
  return text.slice(0, MAX_CLEANED_LENGTH).replace(/\S+$/, '');
}

function redact(text: string, apiKey: string): string {
  return shorten(text)
    .replace(/\s+/g, ' ')
    // Control and invisible characters could change a terminal or hide a key.
    .replace(/\p{C}/gu, '')
    .replaceAll(apiKey, '[removed]')
    .replace(/\b(AIza|AQ\.)[\w.-]+/g, '[removed]')
    .replace(/https?:\/\/\S+/g, '[link]')
    .replace(/\S+@\S+/g, '[removed]')
    .replace(/projects\/[\w.:-]+/gi, 'project [removed]')
    .replace(LABELLED_PROJECT, 'project [removed]')
    .replace(NAMED_PROJECT, 'project [removed]')
    // Project numbers are long. Limits such as 250000 stay readable.
    .replace(/\d{9,}/g, '[removed]')
    .trim()
    .slice(0, MAX_MESSAGE_LENGTH);
}

function secondsToMs(value: unknown): number | null {
  const match = /^(\d+(?:\.\d+)?)s?$/.exec(String(value ?? '').trim());
  return match ? Math.ceil(Number(match[1]) * 1_000) : null;
}

/** The quota names in Google's general format, such as "...RequestsPerDayPerProject...". */
function limitFromQuotaNames(details: Record<string, unknown>[]): RateLimitInfo['limit'] {
  const names = JSON.stringify(details.map((detail) => detail.violations ?? []));
  if (/PerDay/i.test(names)) return 'daily';
  return /Per(Minute|Second)/i.test(names) ? 'temporary' : 'unknown';
}

/** Reads a 429 answer. Anything missing or unexpected becomes null or "unknown", never a guess. */
export function describeRateLimit(
  bodyText: string,
  retryAfterHeader: string | null,
  apiKey: string,
): RateLimitInfo {
  let body: unknown = null;
  try {
    body = JSON.parse(bodyText);
  } catch {
    // Not JSON: only the header can help.
  }
  const parsed = errorBodySchema.safeParse(body);
  const { code, status, message = '', details } = parsed.success
    ? parsed.data.error
    : { code: null, status: null, message: '', details: [] };

  const isProviderCode = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.length <= 64 &&
    PROVIDER_CODE.test(value) &&
    !value.includes(apiKey);
  const providerCode = [code, status].find(isProviderCode) ?? null;
  const fromNames = limitFromQuotaNames(details);
  const fromCode = LIMIT_BY_CODE[String(providerCode)] ?? 'unknown';
  return {
    // If the two disagree, "daily" wins, because it stops instead of repeating requests.
    limit: fromNames === 'daily' || fromCode === 'unknown' ? fromNames : fromCode,
    providerCode,
    providerMessage: redact(message, apiKey) || null,
    retryAfterMs:
      secondsToMs(details.find((detail) => 'retryDelay' in detail)?.retryDelay) ??
      secondsToMs(retryAfterHeader) ??
      secondsToMs(/retry in (\d+(?:\.\d+)?s)/i.exec(message)?.[1]),
  };
}
