import { expect, test, type Page } from '@playwright/test'
import { operatorRecords } from '../test/fixtures/operator'
import { createHash } from 'node:crypto'
import { Keypair, PublicKey } from '@solana/web3.js'
import { poolBytes, poolAddress, creator } from '../test/fixtures/pool'
import { memberAddress, proposalAddress, proposalBytes, memberBytes, programId, withdrawalBytes, writer } from '../test/fixtures/governance'
const account = (bytes: Buffer) => ({ data: [bytes.toString('base64'),'base64'], executable:false, lamports:10000000, owner:programId, rentEpoch:0, space:bytes.length })
async function setup(page: Page, signing = false, operator?: ReturnType<typeof operatorRecords>) {
  const keypair = Keypair.fromSeed(new Uint8Array(32).fill(7))
  const walletAddress = signing ? keypair.publicKey.toBase58() : creator
  const walletMember = PublicKey.findProgramAddressSync([Buffer.from('member'),new PublicKey(poolAddress).toBuffer(),new PublicKey(walletAddress).toBuffer()],new PublicKey(programId))[0].toBase58()
  const member = memberBytes();new PublicKey(walletAddress).toBuffer().copy(member,40)
  const global = PublicKey.findProgramAddressSync([Buffer.from('global')], new PublicKey(programId))[0].toBase58()
  const config = writer('GlobalConfig')
  config.key(creator); config.key(memberAddress); config.key(poolAddress); config.zeros(10)
  const globalBytes = config.result()
  let broadcasts=0
  const pool = operator?.pool ?? poolBytes({locked:false})
  pool.writeUInt32LE(5001,136)
  let proposals = operator ? [proposalBytes(0, 2, 0, false, pool.length === 905)] : [proposalBytes(3,0)]
  const outcomes = new Map<string, Buffer>()
  await page.addInitScript(({ address, secret }) => {
    Object.assign(window, { solana: { isPhantom:true, connect:async()=>({publicKey:{toBase58:()=>address}}), disconnect:async()=>{}, on:()=>{}, removeListener:()=>{}, signTransaction:async()=>{throw new Error('User rejected governance transaction.')} } })
      Object.assign(window, { governanceSecret: secret })
  }, { address: walletAddress, secret: Array.from(keypair.secretKey) })
  await page.route('**/__comfi/mock-wallet/pools',route=>route.fulfill({json:{pools:[{address:poolAddress,data:pool.toString('base64'),vaultBalanceAtomic:'100000000'}]}}))
  await page.route('http://127.0.0.1:8899/',route=>{
    const { method, params, id }=route.request().postDataJSON()
    let result: unknown
    switch(method) {
      case 'getMultipleAccounts':result={context:{slot:1},value:params[0].map((address:string)=>address===walletMember?account(member):outcomes.has(address)?account(outcomes.get(address)!):null)};break
      case 'getHealth':result='ok';break
      case 'sendTransaction':broadcasts++;return route.fulfill({json:{jsonrpc:'2.0',id,error:{code:-32000,message:'Unexpected transaction broadcast'}}})
      case 'getAccountInfo':result={context:{slot:1},value:account(params[0] === global ? globalBytes : pool)};break
      case 'getTokenAccountBalance':result={context:{slot:1},value:{amount:'100000000',decimals:6,uiAmount:100}};break
      case 'getSlot':result=1;break
      case 'getBlockTime':result=1790000000;break
      case 'getFeeForMessage': result = { context: { slot: 1 }, value: 5000 }; break
      case 'getBalance': result = { context: { slot: 1 }, value: 1000000000 }; break
      case 'getMinimumBalanceForRentExemption': result = (128 + params[0]) * 6960; break
      case 'getLatestBlockhash':result={context:{slot:1},value:{blockhash:creator,lastValidBlockHeight:1000}};break
      case 'getProgramAccounts': {
        const discriminator=params[1].filters[0].memcmp?.bytes
        // Compare raw 8-byte discriminator through a tiny independent encoder.
        const encode=(bytes:Buffer)=>{let n=BigInt('0x'+bytes.toString('hex')),s='';const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';while(n){s=alphabet[Number(n%58n)]+s;n/=58n}return s}
        const disc=(name:string)=>encode(createHash('sha256').update(`account:${name}`).digest().subarray(0,8))
        const row = ({ pubkey, bytes }: { pubkey: string; bytes: Buffer }) => ({ pubkey, account: account(bytes) })
        if (operator && params[1].filters[0].memcmp?.offset === 10) result = operator.records.map(row)
        else if (operator && params[1].filters[0].dataSize === 129) result = [row(operator.rebate)]
        else if (operator && discriminator === disc('RolloverProgress')) result = [row(operator.progress)]
        else if(discriminator===disc('Proposal'))result=proposals.map((b,i)=>({pubkey:i===0?proposalAddress:PublicKey.findProgramAddressSync([Buffer.from('proposal'),new PublicKey(poolAddress).toBuffer(),Buffer.from([i,0,0,0,0,0,0,0])],new PublicKey(programId))[0].toBase58(),account:account(b)}))
        else if(discriminator===disc('Member'))result=[{pubkey:walletMember,account:account(member)}]
        else if(discriminator===disc('WithdrawalRequest'))result=[{pubkey:proposalAddress,account:account(operator?.request ?? withdrawalBytes())}]
        else result=[]
        break
      }
      default: return route.fulfill({json:{jsonrpc:'2.0',id,error:{code:-32601,message:`Unhandled test RPC: ${method}`}}})
    }
    return route.fulfill({json:{jsonrpc:'2.0',id,result}})
  })
  await page.goto('/?dev=true')
  await page.getByTestId('pool-pool-0').click()
  await page.getByTestId('tab-proposals').click()
  await expect(page.getByRole('heading',{name:'Governance & proposals'})).toBeVisible()
  return { globalBytes, outcomes, getBroadcasts:()=>broadcasts, setProposals: (next:Buffer[])=>{proposals=next} }
}
async function connect(page:Page){
 await page.getByRole('button',{name:'⚡ ComFi Wallet',exact:true}).click()
 await page.getByRole('button',{name:'Phantom',exact:true}).click()
 await page.getByRole('button',{name:'Connect Phantom',exact:true}).click()
 await page.getByRole('button',{name:'Done',exact:true}).click()
}
test('governance displays chain lifecycle, voting breakdown and rejected signatures',async({page})=>{
 await setup(page);await connect(page)
 await expect(page.locator('.governance-proposal .tag')).toHaveText('Open')
 await page.getByRole('button',{name:'Vote',exact:true}).click()
 const dialog=page.getByRole('dialog')
 await expect(dialog).toContainText('3 cycles');await expect(dialog).toContainText('Funded members can vote for closure.')
 await page.screenshot({path:'/tmp/comfi-governance-verification/vote.png',fullPage:true})
 await dialog.getByRole('button',{name:'Vote YES',exact:true}).click()
 await page.getByRole('button', { name: 'Approve action' }).click()
 await expect(dialog.getByRole('alert')).toHaveText('User rejected governance transaction.')
 await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
 await page.getByRole('button',{name:'Create Proposal',exact:true}).click()
 await expect(page.getByRole('dialog').getByLabel('Proposal type').locator('option')).toHaveCount(5)
 await page.getByRole('dialog').getByLabel('Proposal type').selectOption('ConfigurationModification')
 await expect(page.getByLabel("USDC per operation")).toHaveValue("0.250000")
 await expect(page.getByLabel("USDC cap per cycle")).toHaveValue("3.000000")
 await page.screenshot({path:'/tmp/comfi-governance-verification/create.png',fullPage:true})
 await page.getByRole('dialog').getByLabel('voteThreshold',{exact:true}).fill('100')
 await page.getByRole('dialog').getByRole('button',{name:'Submit proposal',exact:true}).click()
 await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Vote threshold must be 5001')
})
test('withdrawal vote discloses the exact destination and rejects a mint change before signing', async ({ page }) => {
  const fixture = await setup(page)
  fixture.setProposals([proposalBytes(1)])
  await connect(page)
  await page.getByRole('button', { name: 'Vote', exact: true }).click()
  const dialog = page.getByRole('dialog')
  for (const text of ['$5.00', creator, memberAddress, 'A third party may control', 'account is recreated', 'cannot be redirected']) {
    await expect(dialog).toContainText(text)
  }
  const yes = dialog.getByRole('button', { name: 'Vote YES', exact: true })
  await expect(yes).toBeEnabled()
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 960 })
    expect(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true)
    await page.screenshot({ path: '/tmp/comfi-governance-verification/payment-' + width + '.png' })
  }
  new PublicKey(poolAddress).toBuffer().copy(fixture.globalBytes, 40)
  await yes.click()
  await expect(dialog.getByRole('alert')).toContainText('Payment details changed')
  expect(fixture.getBroadcasts()).toBe(0)
})

test('an unreadable mint blocks YES and still allows NO', async ({ page }) => {
  const fixture = await setup(page)
  fixture.globalBytes[0] ^= 1
  fixture.setProposals([proposalBytes(1)])
  await connect(page)
  await page.getByRole('button', { name: 'Vote', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Cannot verify withdrawal amount, token account and mint')
  await expect(dialog.getByRole('button', { name: 'Vote YES', exact: true })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Vote NO', exact: true })).toBeEnabled()
})

test('all six actions and terminal states display; governance fits mobile',async({page})=>{
 const fixture=await setup(page)
 fixture.setProposals([proposalBytes(0,0),proposalBytes(1,2),proposalBytes(2,3),proposalBytes(3,4),proposalBytes(4,0),proposalBytes(5,0)])
 await connect(page)
 await expect(page.locator('.governance-proposal')).toHaveCount(6)
 await expect(page.locator('.governance-proposal .tag')).toHaveText(['Open','Executable','Executed','Rejected','Open','Open'])
 const payment = page.locator('.governance-proposal').filter({ hasText: 'ApproveWithdrawal' })
 await expect(payment.getByRole('button', { name: 'Execute proposal' })).toHaveCount(0)
 await expect(payment).toContainText('Earliest eligible rollover ends cycle 11')
 await page.screenshot({path:'/tmp/comfi-governance-verification/list.png',fullPage:true})
 await page.setViewportSize({width:390,height:844})
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
 await page.getByRole('button',{name:'Create Proposal',exact:true}).click()
 await page.getByRole('dialog').getByLabel('Proposal type').selectOption('AdmitMember')
 await expect(page.getByRole('dialog').getByLabel('Candidate wallet')).toBeVisible()
 await page.screenshot({path:'/tmp/comfi-governance-verification/mobile.png',fullPage:true})
})
test('network change during approval prevents transaction broadcast',async({page})=>{
 const fixture=await setup(page,true);await connect(page)
 await page.evaluate(()=>{(window as any).solana.signTransaction=async(tx:any)=>new Promise(resolve=>{(window as any).releaseSignature=()=>{tx.partialSign({publicKey:tx.feePayer,secretKey:new Uint8Array((window as any).governanceSecret)});resolve(tx)}})})
 let broadcasts=0
 await page.route('https://api.devnet.solana.com/',route=>{if(route.request().postDataJSON().method==='sendTransaction')broadcasts++;return route.fulfill({json:{jsonrpc:'2.0',id:route.request().postDataJSON().id,result:route.request().postDataJSON().method==='getProgramAccounts'?[]:'ok'}})})
 await page.getByRole('button',{name:'Vote',exact:true}).click();await page.getByRole('button',{name:'Vote YES',exact:true}).click()
 await page.getByRole('button', { name: 'Approve action' }).click()
 await page.waitForFunction(()=>typeof (window as any).releaseSignature==='function')
 await page.evaluate(()=>{const select=document.querySelector('select[aria-label="Solana network"]') as HTMLSelectElement;select.value='devnet';select.dispatchEvent(new Event('change',{bubbles:true}))})
 await expect(page.getByTestId('localnet-wallet')).toContainText('api.devnet.solana.com')
 await page.evaluate(()=>(window as any).releaseSignature())
 await expect(page.getByRole('dialog')).toHaveCount(0)
 expect(broadcasts+fixture.getBroadcasts()).toBe(0)
})


test('rollover review links show the failed attempt, fresh tally and no standalone payment action', async ({ page }) => {
  const fixture = await setup(page)
  const id = Buffer.alloc(8)
  id.writeBigUInt64LE(1n)
  const successor = PublicKey.findProgramAddressSync([Buffer.from('proposal'), new PublicKey(poolAddress).toBuffer(), id], new PublicKey(programId))[0]
  const outcome = PublicKey.findProgramAddressSync([Buffer.from('withdrawal-outcome'), new PublicKey(proposalAddress).toBuffer()], new PublicKey(programId))[0]
  const bytes = writer('WithdrawalOutcome')
  bytes.key(proposalAddress); bytes.key(proposalAddress); bytes.u64(8n); bytes.byte(0); bytes.byte(1); bytes.key(successor.toBase58())
  fixture.outcomes.set(outcome.toBase58(), bytes.result())
  const fresh = proposalBytes(1, 1)
  fresh.writeBigUInt64LE(1n, 40)
  fresh.writeUInt32LE(0, 113)
  fixture.setProposals([proposalBytes(1, 5), fresh])
  await page.goto(`/?dev=true&comfiAction=roll_cycle&pool=${poolAddress}`)
  await expect(page.getByRole('region', { name: 'Rollover status' })).toContainText('Estimated rebate')
  const failure = page.locator('#proposal-0')
  await expect(failure).toContainText('could not fund all due withdrawals')
  await expect(failure).toContainText('Current tally · YES 0 · NO 0')
  await expect(page.getByRole('button', { name: 'Execute proposal' })).toHaveCount(0)
  await failure.getByRole('link', { name: 'Fresh vote #1' }).click()
  await expect(page).toHaveURL(/#proposal-1$/)
  await page.screenshot({ path: test.info().outputPath('rollover-failure.png'), fullPage: true })
  expect(fixture.getBroadcasts()).toBe(0)
})

for (const won of [false, true]) test(`independent closure ${won ? 'recovery' : 'voting'} and accepted payments remain accessible during rollover`, async ({page}) => {
  const fixture = await setup(page, false, operatorRecords(won))
  await connect(page)
  const status = page.getByRole('region', { name: 'Rollover status' })
  await expect(status).toContainText('Committed cycle 9')
  await expect(status).toContainText('Staged for cycle 10')
  await expect(page.getByRole('button', {name:'Create Proposal'})).toBeDisabled()
  await expect(page.getByRole('button', {name:'Execute proposal'})).toHaveCount(0)
  const ballot = page.getByRole('region', {name: 'Closure ballot'})
  await expect(ballot).toContainText('2 YES required')
  const action = ballot.getByRole('button', {name: won ? /Recover and close/ : 'Vote YES to close'})
  await expect(action).toBeEnabled()
  if (won) await expect(ballot).toContainText('Recovery deadline')
  await expect(page.getByRole('button', {name:'Deliver payment'})).toBeEnabled()
  await expect(page.getByRole('button', {name:'Deliver rebate'})).toBeEnabled()
  await page.screenshot({path:`/private/tmp/comfi-governance-verification/${won ? 'recovery' : 'closure'}.png`, fullPage:true})
  await action.click()
  await page.getByRole('button', { name: 'Approve action' }).click()
  await expect(page.getByRole('alert')).toContainText('User rejected governance transaction.')
  expect(fixture.getBroadcasts()).toBe(0)
})

test('closure shows cumulative objection capacity during an unfinished rollover', async ({page}) => {
  await setup(page, false, operatorRecords(false, true))
  await connect(page)
  const ballot = page.getByRole('region', { name: 'Closure ballot' })
  await expect(page.locator('#proposal-0')).toContainText('2 of 3 available VTC cast')
  await expect(ballot).toContainText('2 available VTC')
  await expect(ballot).toContainText('1 NO would block')
  await expect(ballot.getByRole('button', { name: 'Vote NO to closure' })).toBeEnabled()
  await page.screenshot({path:'/private/tmp/comfi-governance-verification/vtc.png', fullPage:true})
})
