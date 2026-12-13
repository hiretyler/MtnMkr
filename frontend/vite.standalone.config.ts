import { defineConfig } from 'vite'

// Builds the offline standalone viewer as a single classic IIFE bundle.
// The main build publishes this intermediate file under its content hash.
export default defineConfig({
  publicDir: false,
  build: {
    outDir: '.standalone',
    sourcemap: false,
    lib: {
      entry: 'src/standalone/main.ts',
      name: 'MtnMkrStandalone',
      formats: ['iife'], // guarantees ONE chunk, file:// safe
      fileName: () => 'standalone-viewer.js',
    },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
  // lib mode doesn't substitute it
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
})
