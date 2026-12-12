import { randomBytes } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { consoleApi } from './src/backend/console-api.js'
import * as backend from './src/backend/localnet.js'

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function testBackendApiPlugin(): Plugin {
  return {
    name: 'comfi-testing-api',
    configureServer(server) {
      const password = randomBytes(24).toString('base64url')
      server.middlewares.use(consoleApi(password, backend))
      server.httpServer?.once('listening', () => {
        server.config.logger.info(`Testing console login — user fixture, password ${password}`)
      })
    },
  }
}

export default defineConfig({
  envDir: workspaceRoot,
  server: {
    host: '127.0.0.1',
    port: 5174,
    cors: false,
    fs: {
      allow: ['apps/testing', 'apps/shared', 'node_modules'].map(path => resolve(workspaceRoot, path)),
    },
  },
  plugins: [react(), testBackendApiPlugin()],
})
