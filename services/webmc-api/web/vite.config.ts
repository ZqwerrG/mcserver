import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  base: '/assets/',
  build: {
    target: 'es2022',
    rollupOptions: {
      input: { admin: 'src/admin.ts', setup: 'src/setup.ts', portal: 'src/portal.ts' },
      output: { entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js', assetFileNames: '[name][extname]' },
    },
  },
});