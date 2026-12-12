import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 构建时通过 `vite build --base ./` 输出相对路径，dist 可托管在任意静态站点子目录。
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: false,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
});
