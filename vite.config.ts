import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The companion server (server/index.ts) hosts Vite in middleware mode during `npm run dev`,
// so /api and the app share one origin and one port.
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', sourcemap: true },
  test: { include: ['tests/**/*.test.ts'], environment: 'node' },
} as never);
