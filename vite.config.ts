import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    // 古い iPhone でも動くようにする
    target: ['es2020', 'safari14'],
    cssTarget: 'safari14',
    modulePreload: { polyfill: false },
  },
  server: { proxy: { '/api': 'http://127.0.0.1:8790' } },
});
