// Builds the UI design preview (preview.html + src/ui/preview.tsx) with mock data.
// Output goes to its own ignored folder so it never mixes with the app bundle.
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  esbuild: { jsx: 'automatic' },
  resolve: { dedupe: ['react', 'react-dom'] },
  build: {
    outDir: 'dist-preview',
    emptyOutDir: true,
    rollupOptions: { input: 'preview.html' },
  },
});
