import { defineConfig } from 'vite';

export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/BeamCtl-web/' : '/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
}));
