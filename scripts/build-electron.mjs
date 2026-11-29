// Bundles the Electron main process (electron/main.ts + the companion server) into one CommonJS file.
// The page itself is built by Vite into dist/; electron-builder packs both.
import { build } from 'esbuild';

await build({
  entryPoints: ['electron/main.ts'],
  outfile: 'dist-electron/main.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: true,
  // electron is provided at runtime; vite is only imported in dev mode (never in the app).
  external: ['electron', 'vite'],
  logLevel: 'info',
});
