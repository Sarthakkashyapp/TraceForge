import { createPublicKey } from 'node:crypto';
import { z } from 'zod';

/** A setting that may be missing. Blank counts as missing. */
const optionalSetting = z
  .string()
  .trim()
  .transform((value) => value || undefined)
  .optional();

/** Accepts the key as Clerk shows it, or on one line. A private key does not parse as this type. */
function readPublicKey(value: string): string | null {
  const key = Buffer.from(value.replace(/-----[A-Z ]+-----|\\n|\s/g, ''), 'base64');
  try {
    return createPublicKey({ key, format: 'der', type: 'spki' }).export({ format: 'pem', type: 'spki' }).toString();
  } catch {
    return null;
  }
}

const configSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  /** The only website whose browser code may call this API. */
  WEB_ORIGIN: z
    .url({ protocol: /^https?$/ })
    .default('http://localhost:3000')
    .transform((url) => new URL(url).origin),
  /** Render sets this by itself. There, Cloudflare handles every public request. */
  RENDER: z
    .string()
    .optional()
    .transform((value) => value === 'true'),
  /** PostgreSQL, through the pooled address. Without it, everything is lost at a restart. */
  DATABASE_URL: optionalSetting.refine((url) => !url || /^postgres(ql)?:\/\//.test(url), {
    error: 'Must start with postgresql://',
  }),
  /** Clerk's public key ("JWKS public key"). Without it, nobody can use the run routes. */
  CLERK_JWT_KEY: optionalSetting.transform((value, context) => {
    if (value === undefined) return undefined;
    const key = readPublicKey(value);
    if (key !== null) return key;
    // The value is not repeated, in case somebody pasted a secret here.
    context.addIssue({ code: 'custom', message: 'Must be the PEM public key from Clerk' });
    return z.NEVER;
  }),
  GEMINI_API_KEY: optionalSetting,
  GEMINI_MODEL: z
    .string()
    .regex(/^gemini-[a-z0-9.-]+$/)
    .default('gemini-3.5-flash-lite'),
  /** Turns on the protected Gemini check. Leave it unset to keep the check off. */
  GEMINI_CHECK_TOKEN: optionalSetting.refine((token) => !token || token.length >= 32, {
    error: 'Must be at least 32 characters',
  }),
}).refine(({ RENDER, DATABASE_URL }) => !RENDER || DATABASE_URL, {
  path: ['DATABASE_URL'],
  error: 'Must be set on Render, because limits and runs would be lost at every restart',
});
export type Config = z.infer<typeof configSchema>;

/** Stops at startup with a clear message if a setting is wrong. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    throw new Error(`Invalid environment settings:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
