import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      {
        find: /^decode-named-character-reference$/,
        replacement: fileURLToPath(
          new URL(
            './node_modules/decode-named-character-reference/index.js',
            import.meta.url,
          ),
        ),
      },
    ],
  },
  server: { port: 5173, strictPort: true },
})
