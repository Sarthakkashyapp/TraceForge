import { z } from 'zod';

/** A setting that may be missing. Blank counts as missing. */
const optionalSetting = z
  .string()
  .trim()
  .transform((value) => value || undefined)
  .optional();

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
  GEMINI_API_KEY: optionalSetting,
  GEMINI_MODEL: z
    .string()
    .regex(/^gemini-[a-z0-9.-]+$/)
    .default('gemini-3.5-flash-lite'),
  /** Turns on the protected Gemini check. Leave it unset to keep the check off. */
  GEMINI_CHECK_TOKEN: optionalSetting.refine((token) => !token || token.length >= 32, {
    error: 'Must be at least 32 characters',
  }),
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
