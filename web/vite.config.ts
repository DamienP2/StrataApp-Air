// L'interface de Strata Air. `npm run dev` : avec strata-air lancé à côté (AIR, sinon
// http://127.0.0.1:8105). `npm run build` : dist/, embarqué dans le binaire strata-air.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const air = process.env.AIR ?? 'http://127.0.0.1:8105';

export default defineConfig({
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom', 'zustand', 'lucide-react'] },
  build: { assetsDir: 'assets' },
  server: { proxy: { '/api': air } },
});
