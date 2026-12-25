// node evals/run.mjs [--ref <branch|commit>] [name filter]
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  options: { ref: { type: 'string' } },
  allowPositionals: true,
});

const dir = import.meta.dirname;
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.eval.mjs') && f.includes(positionals[0] ?? ''))
  .map((f) => path.join(dir, f));
if (files.length === 0) {
  console.error(`No evals match "${positionals[0]}"`);
  process.exit(1);
}

const env = { ...process.env };
if (values.ref) env.EVAL_REF = values.ref;
const { status } = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...files], { stdio: 'inherit', env });
process.exit(status ?? 1);
