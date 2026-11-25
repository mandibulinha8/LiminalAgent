import { spawn } from 'node:child_process';
import process from 'node:process';
import electron from 'electron';

const environment = { ...process.env };
delete environment.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, ['apps/desktop/dist/main.mjs'], {
  cwd: process.cwd(),
  env: environment,
  stdio: 'inherit',
});

child.once('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
