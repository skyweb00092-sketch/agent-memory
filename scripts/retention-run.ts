import '../lib/dbGuardInit';
import { getPool } from '../db';
import { runRetentionJob } from '../lib/retention';

function parseDurationMs(spec: string): number {
  const m = /^(\d+)\s*(ms|s|m|h|d)$/i.exec(spec.trim());
  if (!m) return 0;
  const n = Number(m[1]);
  switch (m[2].toLowerCase()) {
    case 'ms':
      return n;
    case 's':
      return n * 1000;
    case 'm':
      return n * 60 * 1000;
    case 'h':
      return n * 3600 * 1000;
    case 'd':
      return n * 86400 * 1000;
    default:
      return 0;
  }
}

async function main() {
  const idx = process.argv.indexOf('--clock-skew');
  const eq = process.argv.find((a) => a.startsWith('--clock-skew='));
  const rawSkew =
    (idx >= 0 ? process.argv[idx + 1] : undefined) ||
    (eq ? eq.split('=')[1] : undefined) ||
    process.env.npm_config_clock_skew ||
    '0d';

  const clockSkewMs = parseDurationMs(rawSkew);
  const res = await runRetentionJob({ clockSkewMs });
  console.log(JSON.stringify({ clockSkewMs, ...res }));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await getPool().end().catch(() => undefined);
  });
