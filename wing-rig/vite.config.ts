import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        mix: path.resolve(__dirname, 'mix/index.html'),
      },
      output: {
        manualChunks: {
          xyflow: ['@xyflow/react'],
          icons: ['lucide-react'],
        },
      },
    },
  },
});
