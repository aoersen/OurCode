import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'dist-electron',
      emptyOutDir: false,
      rollupOptions: {
        external: ['better-sqlite3', 'node-pty'],
        input: {
          main: resolve(__dirname, 'electron/main.ts'),
          // Chat-history SQLite hot path (message hydration + session writes)
          // runs on this worker thread; see electron/services/sqlite-worker.ts.
          'sqlite-worker': resolve(__dirname, 'electron/services/sqlite-worker.ts'),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'dist-electron',
      emptyOutDir: false,
      rollupOptions: {
        input: {
          preload: resolve(__dirname, 'electron/preload.ts'),
        },
      },
    },
  },
  renderer: {
    root: '.',
    build: {
      outDir: 'dist-electron/renderer',
      // Stale hashed chunks used to accumulate across builds (the main/preload
      // outputs live in the same dist-electron root, so only the renderer's own
      // subdirectory is emptied).
      emptyOutDir: true,
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'index.html'),
        },
      },
    },
    resolve: {
      alias: {
        '@': resolve('src'),
        '@shared': resolve('shared'),
      },
    },
    plugins: [react()],
  },
})
