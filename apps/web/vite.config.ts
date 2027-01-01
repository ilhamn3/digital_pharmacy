/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3005,
    host: '0.0.0.0',
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true
      }
    }
  },
  test: {
    globals: true,
    environment: 'jsdom',
    // Each worker holds its own jsdom and copy of the app. One per CPU core runs a small machine out
    // of memory, and then every test waits for the disk.
    maxWorkers: 4,
    minWorkers: 1,
    setupFiles: ['./src/test/setup.ts']
  }
});
