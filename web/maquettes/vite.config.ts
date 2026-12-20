// Les maquettes : vite build --config maquettes/vite.config.ts, MAQUETTE=canaux (par défaut) ou air
// (voir docs/maquettes/build-canaux.mjs et build-air.mjs).
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: import.meta.dirname,
  base: './',
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom', 'zustand', 'lucide-react'] },
  build: { outDir: process.env.MAQUETTE_OUT ?? 'dist', emptyOutDir: true, assetsInlineLimit: 100_000_000, cssCodeSplit: false, rolldownOptions: { input: `${process.env.MAQUETTE ?? 'canaux'}.html`, output: { codeSplitting: false } } },
});
