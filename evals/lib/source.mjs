// Loads the app's real source for evals, without installed dependencies.
//
// EVAL_REF=<branch|commit> reads files from that git ref (via `git show`, no
// checkout needed). Unset, files come from the working tree, uncommitted
// changes included.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const REF = process.env.EVAL_REF || null;
export const TARGET = REF ?? 'working tree';

export function readSource(file) {
  if (!REF) return readFileSync(path.join(ROOT, file), 'utf8');
  return execFileSync('git', ['show', `${REF}:${file}`], { cwd: ROOT, encoding: 'utf8' });
}

// Specifier -> object of exports. Anything a loaded app file imports must be
// listed here; an unlisted import fails loudly rather than being guessed at.
const mocks = new Map();
globalThis.__evalMocks = mocks;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('eval-app:')) return { url: specifier, shortCircuit: true };
    if (context.parentURL?.startsWith('eval-app:')) {
      if (!mocks.has(specifier)) throw new Error(`No mock for "${specifier}", imported by ${context.parentURL}`);
      return { url: `eval-mock:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('eval-app:')) {
      // Node strips the TypeScript types itself; the code is otherwise as written.
      return { format: 'module-typescript', source: readSource(url.slice('eval-app:'.length)), shortCircuit: true };
    }
    if (url.startsWith('eval-mock:')) {
      const specifier = url.slice('eval-mock:'.length);
      const lines = Object.keys(mocks.get(specifier)).map((name) =>
        name === 'default' ? 'export default m.default;' : `export const ${name} = m.${name};`);
      const source = `const m = globalThis.__evalMocks.get(${JSON.stringify(specifier)});\n${lines.join('\n')}`;
      return { format: 'module', source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

export function loadApp(file, imports = {}) {
  for (const [specifier, exports] of Object.entries(imports)) mocks.set(specifier, exports);
  return import(`eval-app:${file}`);
}
