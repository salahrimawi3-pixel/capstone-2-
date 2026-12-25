import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const proxy = {
  '/api': {
    target: process.env.VITE_BACKEND_ORIGIN || 'http://127.0.0.1:3000',
    changeOrigin: true,
    secure: false,
  },
};

export default defineConfig({
  plugins: [react()],
  base: './',
  server: {
    proxy,
  },
  preview: {
    proxy,
  },
});