import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Built into ../www/brewflow, which is copied to /config/www/brewflow in
// Home Assistant and served at /local/brewflow/.
export default defineConfig({
  base: '/local/brewflow/',
  plugins: [react()],
  build: { outDir: '../www/brewflow', emptyOutDir: true },
});
