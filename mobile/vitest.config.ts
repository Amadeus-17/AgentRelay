import { defineConfig } from 'vite';

// Run the same node:test suites with Vitest when using the gateway's shared test tools.
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  // ApprovalDock is imported from the gateway. Match the app's single React runtime.
  resolve: { dedupe: ['react', 'react-dom'] },
  plugins: [{
    name: 'node-test-imports',
    enforce: 'pre',
    transform(code, id) {
      if (!/\.test\.(?:mjs|ts)$/.test(id)) return;
      return code.replace(/import (?:test|\{ test \}) from 'node:test';/g, "import { test } from 'vitest';");
    },
  }],
});
