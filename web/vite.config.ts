import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const server = 'http://localhost:29828';

export default defineConfig({
  plugins: [react()],
  // The page's CSP allows files from our own origin only, so nothing may be inlined.
  build: { assetsInlineLimit: 0, target: 'es2022' },
  server: { proxy: { '/api': server, '/ws': { target: server, ws: true } } },
});
