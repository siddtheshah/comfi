import { PublicKey } from '@solana/web3.js'
import { DEFAULT_DEV_RPC, initialNetwork, validateNetwork, validateRpcEndpoint, type SolanaNetwork } from './network.ts'

type Deployment = { endpoint: string; programId: string }
export type AppDeployment = {
  devMode: boolean
  initialNetwork: SolanaNetwork
  deployments: Partial<Record<SolanaNetwork, Deployment>>
  mockPublicKey?: string
}

function programAddress(value: string | undefined, setting: string): string {
  if (!value?.trim()) throw new Error(`Set ${setting} to the deployed ComFi program address.`)
  return new PublicKey(value.trim()).toBase58()
}

export function getDeployment(config: AppDeployment, network: SolanaNetwork): Deployment {
  const deployment = config.deployments[validateNetwork(network)]
  if (!deployment) throw new Error(`The ${network} network is unavailable in this view.`)
  return deployment
}

export function isDevMode(search: string): boolean {
  return new URLSearchParams(search).get('dev') === 'true'
}

export function readAppDeployment(search: string, env: Record<string, string | undefined>):
  { deployment: AppDeployment; error?: never } | { deployment?: never; error: Error } {
  try {
    return { deployment: resolveAppDeployment(search, env) }
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }
}

export function resolveAppDeployment(search: string, env: Record<string, string | undefined>): AppDeployment {
  if (!isDevMode(search)) {
    if (!env.VITE_MAINNET_RPC?.trim() || !env.VITE_MAINNET_PROGRAM_ID?.trim()) {
      throw new Error('Configure VITE_MAINNET_RPC and VITE_MAINNET_PROGRAM_ID when building the app.')
    }
    return {
      devMode: false,
      initialNetwork: 'mainnet',
      deployments: {
        mainnet: {
          endpoint: validateRpcEndpoint(env.VITE_MAINNET_RPC),
          programId: programAddress(env.VITE_MAINNET_PROGRAM_ID, 'VITE_MAINNET_PROGRAM_ID'),
        },
      },
    }
  }

  const startupNetwork = env.VITE_SOLANA_RPC
    ? initialNetwork(env.VITE_SOLANA_RPC, env.VITE_SOLANA_NETWORK)
    : env.VITE_SOLANA_NETWORK || 'localnet'
  if (startupNetwork !== 'localnet' && startupNetwork !== 'devnet') {
    throw new Error('Development mode supports Localnet and Devnet. Set VITE_SOLANA_NETWORK accordingly.')
  }
  const localnetRpc = (startupNetwork === 'localnet' && env.VITE_SOLANA_RPC) || env.VITE_LOCALNET_RPC || DEFAULT_DEV_RPC.localnet
  const devnetRpc = (startupNetwork === 'devnet' && env.VITE_SOLANA_RPC) || env.VITE_DEVNET_RPC || DEFAULT_DEV_RPC.devnet
  return {
    devMode: true,
    initialNetwork: startupNetwork,
    deployments: {
      localnet: {
        endpoint: validateRpcEndpoint(localnetRpc),
        programId: programAddress(env.VITE_LOCALNET_PROGRAM_ID || env.VITE_PROGRAM_ID, 'VITE_LOCALNET_PROGRAM_ID or VITE_PROGRAM_ID'),
      },
      devnet: {
        endpoint: validateRpcEndpoint(devnetRpc),
        programId: programAddress(env.VITE_DEVNET_PROGRAM_ID || env.VITE_PROGRAM_ID, 'VITE_DEVNET_PROGRAM_ID or VITE_PROGRAM_ID'),
      },
    },
    mockPublicKey: env.VITE_MOCK_WALLET_PUBLIC_KEY?.trim() || undefined,
  }
}

export function localnetTestDeployment(config: AppDeployment): Deployment | undefined {
  const localnet = config.deployments.localnet
  if (!localnet) return
  const { hostname } = new URL(localnet.endpoint)
  if (hostname === 'localhost' || hostname === '127.0.0.1') return localnet
}
