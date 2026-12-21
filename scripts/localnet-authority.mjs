import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Keypair, PublicKey } from '@solana/web3.js';

export const BPF_LOADER_UPGRADEABLE_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
export const DEFAULT_LOCALNET_PAYER_PATH = '/tmp/comfi-local-payer.json';

export async function readOptionalFileText(filePath) {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function statOptional(filePath) {
  try {
    return await stat(filePath);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function isSameExistingFile(pathA, pathB) {
  if (resolve(pathA) === resolve(pathB)) {
    return true;
  }
  const [statA, statB] = await Promise.all([statOptional(pathA), statOptional(pathB)]);
  return Boolean(statA && statB && statA.dev === statB.dev && statA.ino === statB.ino);
}

export function parseLocalnetRpcUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('Localnet RPC URL must be a non-empty string.');
  }
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Refusing to run outside localnet: unsupported protocol in ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Refusing to run with embedded credentials in RPC URL: ${trimmed}`);
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(`Refusing to run outside localnet: ${trimmed}`);
  }
  return trimmed;
}

export function parseKeypairJson(rawText, sourceLabel = 'keypair') {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new Error(`Invalid keypair JSON in ${sourceLabel}: content is empty.`);
  }
  const parsed = JSON.parse(rawText);
  if (!Array.isArray(parsed) || parsed.length !== 64) {
    throw new Error(`Invalid keypair JSON in ${sourceLabel}: expected a 64-byte array.`);
  }
  for (let index = 0; index < parsed.length; index += 1) {
    const byte = parsed[index];
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new Error(`Invalid keypair JSON in ${sourceLabel}: byte at index ${index} must be an integer 0..255.`);
    }
  }
  return Keypair.fromSecretKey(Uint8Array.from(parsed));
}

export async function loadKeypairFile(filePath) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new Error('Keypair file path must be a non-empty string.');
  }
  const resolvedPath = resolve(filePath.trim());
  const rawText = await readFile(resolvedPath, 'utf8');
  return parseKeypairJson(rawText, resolvedPath);
}

export async function writeRestrictedKeypairFile(filePath, keypair) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new Error('Target keypair path must be a non-empty string.');
  }
  if (!(keypair instanceof Keypair)) {
    throw new Error('Expected a Solana Keypair instance.');
  }
  const resolvedPath = resolve(filePath.trim());
  await mkdir(dirname(resolvedPath), { recursive: true, mode: 0o700 });
  await writeFile(resolvedPath, JSON.stringify(Array.from(keypair.secretKey)), { encoding: 'utf8', mode: 0o600 });
  await chmod(resolvedPath, 0o600);
  return resolvedPath;
}

export function parseUpgradeableProgramData(programId, programAccount, programDataAccount) {
  const programKey = programId instanceof PublicKey ? programId : new PublicKey(programId);
  const [expectedProgramData] = PublicKey.findProgramAddressSync(
    [programKey.toBuffer()],
    BPF_LOADER_UPGRADEABLE_ID,
  );

  if (!programAccount) {
    throw new Error(`Program ${programKey.toBase58()} is not deployed on localnet.`);
  }
  if (!programAccount.executable) {
    throw new Error(`Program ${programKey.toBase58()} account is not executable.`);
  }
  if (!programAccount.owner?.equals(BPF_LOADER_UPGRADEABLE_ID)) {
    throw new Error(`Program ${programKey.toBase58()} is not owned by BPFLoaderUpgradeable.`);
  }
  const programBytes = Buffer.from(programAccount.data);
  if (programBytes.length < 36 || programBytes.readUInt32LE(0) !== 2) {
    throw new Error(`Program ${programKey.toBase58()} has invalid UpgradeableLoaderState::Program bytes.`);
  }
  const linkedProgramData = new PublicKey(programBytes.subarray(4, 36));
  if (!linkedProgramData.equals(expectedProgramData)) {
    throw new Error(
      `Program ${programKey.toBase58()} points to ProgramData ${linkedProgramData.toBase58()}, expected ${expectedProgramData.toBase58()}.`,
    );
  }

  if (!programDataAccount) {
    throw new Error(`Missing ProgramData account ${expectedProgramData.toBase58()} for program ${programKey.toBase58()}.`);
  }
  if (!programDataAccount.owner?.equals(BPF_LOADER_UPGRADEABLE_ID)) {
    throw new Error(`ProgramData ${expectedProgramData.toBase58()} is not owned by BPFLoaderUpgradeable.`);
  }
  const programDataBytes = Buffer.from(programDataAccount.data);
  if (programDataBytes.length < 45 || programDataBytes.readUInt32LE(0) !== 3) {
    throw new Error(`ProgramData ${expectedProgramData.toBase58()} has invalid UpgradeableLoaderState::ProgramData bytes.`);
  }

  const deployedSlot = programDataBytes.readBigUInt64LE(4);
  const authorityOptionTag = programDataBytes[12];
  let upgradeAuthority;
  if (authorityOptionTag === 0) {
    upgradeAuthority = null;
  } else if (authorityOptionTag === 1) {
    upgradeAuthority = new PublicKey(programDataBytes.subarray(13, 45));
  } else {
    throw new Error(`ProgramData ${expectedProgramData.toBase58()} has invalid upgrade authority tag: ${authorityOptionTag}.`);
  }

  return {
    programId: programKey,
    programData: expectedProgramData,
    deployedSlot,
    upgradeAuthority,
  };
}

export async function inspectProgramUpgradeAuthority(connection, programId) {
  if (!connection || typeof connection.getAccountInfo !== 'function') {
    throw new Error('A Solana RPC connection with getAccountInfo is required.');
  }
  const programKey = programId instanceof PublicKey ? programId : new PublicKey(programId);
  const [programData] = PublicKey.findProgramAddressSync(
    [programKey.toBuffer()],
    BPF_LOADER_UPGRADEABLE_ID,
  );
  const [programAccount, programDataAccount] = await Promise.all([
    connection.getAccountInfo(programKey, 'confirmed'),
    connection.getAccountInfo(programData, 'confirmed'),
  ]);
  return parseUpgradeableProgramData(programKey, programAccount, programDataAccount);
}

export async function readEnvVarFromDotEnv(dotEnvPath, key) {
  if (typeof dotEnvPath !== 'string' || dotEnvPath.trim().length === 0) {
    throw new Error('Dotenv file path must be a non-empty string.');
  }
  if (typeof key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`Invalid environment variable name: ${key}`);
  }
  const raw = await readOptionalFileText(resolve(dotEnvPath.trim()));
  if (raw === null) {
    return null;
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const normalized = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
    const separator = normalized.indexOf('=');
    if (separator === -1) continue;
    const name = normalized.slice(0, separator).trim();
    if (name !== key) continue;
    let value = normalized.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1).trim();
    }
    return value.length > 0 ? value : null;
  }
  return null;
}

export async function resolveBootstrapAdministrator(options) {
  if (!options || typeof options !== 'object') {
    throw new Error('resolveBootstrapAdministrator requires an options object.');
  }
  const {
    expectedAuthority,
    authorityRole = 'program upgrade authority',
    stateDir,
    explicitAdministratorPath,
    configuredPayerPath,
    isIsolatedStateDir = false,
    defaultPayerPath = isIsolatedStateDir ? undefined : DEFAULT_LOCALNET_PAYER_PATH,
    syncToStateDir = true,
  } = options;

  if (!(expectedAuthority instanceof PublicKey)) {
    throw new Error('expectedAuthority must be a PublicKey.');
  }
  if (typeof stateDir !== 'string' || stateDir.trim().length === 0) {
    throw new Error('stateDir must be a non-empty path.');
  }

  const resolvedStateDir = resolve(stateDir.trim());
  const targetPath = resolve(resolvedStateDir, 'administrator.json');

  if (explicitAdministratorPath !== undefined && explicitAdministratorPath !== null) {
    if (typeof explicitAdministratorPath !== 'string' || explicitAdministratorPath.trim().length === 0) {
      throw new Error('Administrator keypair path cannot be empty.');
    }
    const resolvedExplicit = resolve(explicitAdministratorPath.trim());
    const candidate = await loadKeypairFile(resolvedExplicit);
    if (!candidate.publicKey.equals(expectedAuthority)) {
      throw new Error(
        `Administrator keypair mismatch: ${resolvedExplicit} (${candidate.publicKey.toBase58()}) does not match on-chain ${authorityRole} (${expectedAuthority.toBase58()}).`,
      );
    }
    const alreadySameFile = await isSameExistingFile(resolvedExplicit, targetPath);
    let synced = false;
    if (syncToStateDir && !alreadySameFile) {
      await writeRestrictedKeypairFile(targetPath, candidate);
      synced = true;
    }
    return {
      keypair: candidate,
      sourcePath: resolvedExplicit,
      syncedPath: syncToStateDir ? targetPath : null,
      synced,
    };
  }

  const candidates = [];
  const addCandidate = (candidatePath) => {
    if (typeof candidatePath !== 'string' || candidatePath.trim().length === 0) return;
    const resolved = resolve(candidatePath.trim());
    if (!candidates.includes(resolved)) {
      candidates.push(resolved);
    }
  };

  addCandidate(targetPath);
  addCandidate(configuredPayerPath);
  if (!isIsolatedStateDir) {
    addCandidate(defaultPayerPath);
  }

  const checked = [];
  for (const candidatePath of candidates) {
    const raw = await readOptionalFileText(candidatePath);
    if (raw === null) {
      checked.push(`${candidatePath} (missing)`);
      continue;
    }
    // Malformed or invalid keypair files must escalate immediately.
    const candidate = parseKeypairJson(raw, candidatePath);
    if (candidate.publicKey.equals(expectedAuthority)) {
      const alreadySameFile = await isSameExistingFile(candidatePath, targetPath);
      let synced = false;
      if (syncToStateDir && !alreadySameFile) {
        await writeRestrictedKeypairFile(targetPath, candidate);
        synced = true;
      }
      return {
        keypair: candidate,
        sourcePath: candidatePath,
        syncedPath: syncToStateDir ? targetPath : null,
        synced,
      };
    }
    checked.push(`${candidatePath} (${candidate.publicKey.toBase58()})`);
  }

  throw new Error(
    `Bootstrap administrator mismatch: on-chain ${authorityRole} is ${expectedAuthority.toBase58()}, ` +
      `but no matching localnet authority keypair was found (checked: ${checked.join(', ')}). ` +
      'Deploy with LOCALNET_PAYER_KEYPAIR or pass --administrator=<path>.',
  );
}
