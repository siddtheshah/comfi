import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Buffer } from 'buffer'
import './styles.css'
import { App } from './App'
import { isDevMode, readAppDeployment } from './deployment'
import { MockWalletProvider } from './wallet'

if (typeof window !== 'undefined' && !('Buffer' in window)) {
  ;(window as unknown as { Buffer: typeof Buffer }).Buffer = Buffer
}

const root = createRoot(document.getElementById('root')!)
const { search } = window.location
const { deployment, error } = readAppDeployment(search, import.meta.env)
if (deployment) {
  root.render(<StrictMode><MockWalletProvider deployment={deployment}><App /></MockWalletProvider></StrictMode>)
} else {
  root.render(
    <main className="deployment-error-page">
      <section className="deployment-error" role="alert">
        <h1>{isDevMode(search) ? 'Development deployment configuration error' : 'ComFi Mainnet deployment is unavailable'}</h1>
        <p>{error.message}</p>
      </section>
    </main>,
  )
}
