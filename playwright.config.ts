import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './apps/web/e2e',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : undefined,
  },
  webServer: {
    command: 'npm run dev --workspace=@comfi/web -- --host 127.0.0.1 --port 4173',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: true,
    env: {
      VITE_MAINNET_RPC: '',
      VITE_MAINNET_PROGRAM_ID: '',
      VITE_SOLANA_NETWORK: 'localnet',
      VITE_SOLANA_RPC: 'http://127.0.0.1:8899',
      VITE_PROGRAM_ID: '3vzvgpB5MWB2cHGPRzWtRmKeQtZVfkffu6uygjoNDDYP',
      VITE_LOCALNET_PROGRAM_ID: '',
      VITE_DEVNET_PROGRAM_ID: '',
      VITE_DEVNET_RPC: 'https://api.devnet.solana.com',
      VITE_MOCK_WALLET_PUBLIC_KEY: 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB',
    },
  },
})
