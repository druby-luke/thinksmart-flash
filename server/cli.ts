// `pnpm dev` / `pnpm start`: the companion server for browser mode (PLAN.md §9).
// Defaults from flashtool.config.json, overrides (and the settings screen's changes) in flashtool.config.local.json.
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startServer, type Config } from './index.ts';

const root = resolve(import.meta.dirname, '..');
const defaults = JSON.parse(await readFile(join(root, 'flashtool.config.json'), 'utf8')) as Partial<Config>;
const dev = process.argv.includes('--dev');
const s = await startServer({ root, defaults, localConfigPath: join(root, 'flashtool.config.local.json'), simDir: join(root, '.sim'), dev });
console.log(`ThinkSmart Flash on ${s.url.replace('127.0.0.1', 'localhost')}  (${dev ? 'dev' : 'production'})`);
console.log(`  image sets: ${s.config.flashDir}`);
console.log(`  backups:    ${s.config.backupsDir}  (simulator: ${s.config.simBackupsDir})`);
