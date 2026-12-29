import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

/** Only this setting is read from .env, so no test can reach the real database or Gemini. */
function readSettings(): Record<string, string | undefined> {
  const file = new URL('../.env', import.meta.url);
  const saved = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
  return { ...saved, ...process.env };
}

/** The same database has the same name and host, whether the address is pooled or direct. */
const identify = (url: string) => {
  const { hostname, port, pathname } = new URL(url);
  return `${hostname.replace('-pooler.', '.')}:${port || 5432}${pathname}`;
};

/** The tests empty this database. Undefined skips them. */
export function findTestDatabase(settings = readSettings()): string | undefined {
  const { TEST_DATABASE_URL: url, DATABASE_URL, DIRECT_URL } = settings;
  if (!url) return undefined;
  for (const real of [DATABASE_URL, DIRECT_URL]) {
    if (real && identify(real) === identify(url)) {
      throw new Error('TEST_DATABASE_URL is the real database. The tests would delete everything in it.');
    }
  }
  return url;
}

/** Applies the real migrations, exactly like a deployment. */
export function migrate(url: string): void {
  const direct = url.replace('-pooler.', '.');
  execFileSync('npx prisma migrate deploy', {
    shell: true,
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, DIRECT_URL: direct },
    stdio: 'pipe',
  });
}
