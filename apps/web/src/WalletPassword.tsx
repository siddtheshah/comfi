import { useImperativeHandle, useRef, type Ref } from 'react'

export function WalletPassword({ read, unlock }: { read: Ref<() => string>; unlock: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  const confirmation = useRef<HTMLInputElement>(null)
  useImperativeHandle(read, () => () => {
    const password = input.current!.value
    input.current!.value = ''
    if (confirmation.current) {
      const matches = confirmation.current.value === password
      confirmation.current.value = ''
      if (!matches) throw new Error('Wallet passwords do not match.')
    }
    return password
  })
  return <>
    <p className="form-note">{unlock ? 'Enter the password for this encrypted wallet.' :
      'Use a unique wallet password of at least 12 characters. Keep it separate from your profile passcode. There is no reset.'}</p>
    <label>Wallet password
      <input ref={input} className="import-input" type="password" autoComplete={unlock ? 'current-password' : 'new-password'} />
    </label>
    {!unlock && <label>Confirm wallet password
      <input ref={confirmation} className="import-input" type="password" autoComplete="new-password" />
    </label>}
  </>
}

export async function downloadWalletBackup(backup: () => Promise<string>) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([await backup()], { type: 'application/json' }))
  link.download = 'comfi-wallet-encrypted.json'
  link.click()
  URL.revokeObjectURL(link.href)
}
