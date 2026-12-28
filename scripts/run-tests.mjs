import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testTemporaryRoot = await mkdtemp(path.join(tmpdir(), 'liminal-test-run-'));
const vitest = path.join(repository, 'node_modules', 'vitest', 'vitest.mjs');

let child;
try {
  child = spawn(process.execPath, [vitest, 'run', ...process.argv.slice(2)], {
    cwd: repository,
    stdio: 'inherit',
    env: {
      ...process.env,
      TEMP: testTemporaryRoot,
      TMP: testTemporaryRoot,
      TMPDIR: testTemporaryRoot,
      LIMINAL_WORKTREE_ROOT: path.join(testTemporaryRoot, 'worktrees'),
    },
  });
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  process.exitCode = exitCode;
} finally {
  await rm(testTemporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
