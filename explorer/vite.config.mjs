import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  publicDir: fileURLToPath(new URL('./public/', import.meta.resolve('explorer/package.json'))),
  plugins: [
    {
      name: 'cgs-contract',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'openapi.json',
          source: readFileSync('openapi.json'),
        })
      },
    },
  ],
})
