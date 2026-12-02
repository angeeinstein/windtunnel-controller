import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The backend (FastAPI) serves /api, the live WebSocket /api/ui/ws and node firmware under /firmware.
// In development Vite proxies them to a backend started with
//   cd backend && uv run windtunnel-backend serve --mode demo --port 8000
const backend = process.env.WT_BACKEND ?? 'http://localhost:8000';

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    proxy: {
      '/api': { target: backend, ws: true, changeOrigin: false },
      '/firmware': { target: backend },
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    chunkSizeWarningLimit: 900,
  },
});
