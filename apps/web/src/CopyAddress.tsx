import { useState } from 'react'

export function CopyAddressButton({ address, label }: { address: string; label: string }) {
  const [result, setResult] = useState<{ address: string; copied: boolean }>()
  const feedback = result?.address === address ? result : undefined
  const title = `Copy ${label}`

  async function copy() {
    try {
      await navigator.clipboard.writeText(address)
      setResult({ address, copied: true })
    } catch {
      setResult({ address, copied: false })
    }
  }

  return <>
    <button type="button" className="address-copy" aria-label={title} title={title} data-copied={feedback?.copied || undefined} onClick={() => void copy()} />
    <span className="address-copy-status" aria-live="polite">{feedback?.copied ? 'Copied' : ''}</span>
    {feedback?.copied === false && <span className="address-copy-error" role="alert">Could not copy</span>}
  </>
}

export function CopyAddress({ address, label, short }: { address: string; label: string; short?: number }) {
  const text = short && address.length > short * 2 ? `${address.slice(0, short)}…${address.slice(-short)}` : address
  return <span className="copy-address">
    <code title={address}>{text}</code>
    <CopyAddressButton address={address} label={label} />
  </span>
}
