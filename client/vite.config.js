import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  optimizeDeps: {
    exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'],
  },

  server: {
    port: 5173,
    // In development, proxy /api requests to the local Express server.
    // This mirrors the production setup (Express serves both) so no
    // hardcoded localhost URLs or CORS headers are needed in client code.
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
    },
  },

  define: {
    // Always '/api' — in production the SPA and API share the same origin.
    __API_BASE__: JSON.stringify(process.env.VITE_API_URL || '/api'),
  },

  build: {
    // Output directly into server/public/ so Express can serve it without
    // a manual copy step. `emptyOutDir` keeps stale hashed assets from piling up.
    outDir: '../server/public',
    emptyOutDir: true,
    sourcemap: false,

    rollupOptions: {
      output: {
        // Split React (stable, rarely changes) from app code so users' browsers
        // can keep caching vendor.js across app deployments.
        manualChunks: {
          vendor: ['react', 'react-dom'],
        },
      },
    },
  },
});
