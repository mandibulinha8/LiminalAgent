import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const rootPkg = JSON.parse(await readFile(path.join(root, '../../package.json'), 'utf8'));
const outdir = path.join(root, 'dist');
const assets = path.join(outdir, 'assets');
await mkdir(outdir, { recursive: true });
await mkdir(assets, { recursive: true });

await Promise.all([
  build({ entryPoints: [path.join(root, 'src/main.ts')], outfile: path.join(outdir, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['electron'] }),
  build({ entryPoints: [path.join(root, 'src/preload.ts')], outfile: path.join(outdir, 'preload.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] }),
  build({ entryPoints: [path.join(root, 'src/renderer.ts')], outfile: path.join(outdir, 'renderer.js'), bundle: true, platform: 'browser', format: 'iife', target: 'chrome130' }),
  copyFile(path.join(root, 'src/index.html'), path.join(outdir, 'index.html')),
  copyFile(path.join(root, 'src/styles.css'), path.join(outdir, 'styles.css')),
  copyFile(path.resolve(root, '../../liminallogo.png'), path.join(assets, 'liminallogo.png')),
  copyFile(path.resolve(root, '../../liminalsmall.png'), path.join(assets, 'liminalsmall.png')),
  writeFile(path.join(outdir, 'package.json'), JSON.stringify({ name: 'liminal-desktop', version: rootPkg.version, private: true, type: 'module', main: 'main.mjs' }, null, 2), 'utf8'),
]);
