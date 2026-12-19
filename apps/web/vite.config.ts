import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The development server forwards server routes to the local server on its default port.
const serverOrigin = 'http://127.0.0.1:3000';

export default defineConfig({
  envDir: false,
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    proxy: {
      // An object, not a plain string: for a string Vite sends the target's host in place of the
      // page's, and the server then refuses to open a lane for the page.
      '/api': { target: serverOrigin },
      '/healthz': serverOrigin,
      '/register': { target: serverOrigin, ws: true },
      '/voice': { target: serverOrigin, ws: true },
    },
  },
});
