import { AwsClient } from 'aws4fetch';
import { secp256k1 } from '@noble/curves/secp256k1';
import {
  type Account,
  type Address,
  type Hex,
  type TransactionSerializable,
  getAddress,
  keccak256,
  serializeTransaction,
} from 'viem';
import { privateKeyToAccount, toAccount } from 'viem/accounts';

const SPKI_SECP256K1_PREFIX = '3056301006072a8648ce3d020106052b8104000a034200';
const KEY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const FACILITATOR_KMS_ENV = [
  'FACILITATOR_KMS_ACCESS_KEY_ID',
  'FACILITATOR_KMS_SECRET_ACCESS_KEY',
  'FACILITATOR_KMS_REGION',
  'FACILITATOR_KMS_KEY_ID',
  'FACILITATOR_KMS_ADDRESS',
] as const;

const EVM_PRIVATE_KEY_ENV = [
  'BASE_FACILITATOR_PRIVATE_KEY',
  'BASE_SEPOLIA_FACILITATOR_PRIVATE_KEY',
  'RADIUS_FACILITATOR_PRIVATE_KEY',
  'RADIUS_TESTNET_FACILITATOR_PRIVATE_KEY',
] as const;

const EVM_ADDRESS_ENV = [
  'BASE_FACILITATOR_ADDRESS',
  'BASE_SEPOLIA_FACILITATOR_ADDRESS',
  'RADIUS_FACILITATOR_ADDRESS',
  'RADIUS_TESTNET_FACILITATOR_ADDRESS',
] as const;

export interface FacilitatorKms {
  sign(keyId: string, digest: Uint8Array): Promise<Uint8Array>;
  getPublicKey(keyId: string): Promise<{ spki: Uint8Array; keySpec: string; keyUsage: string }>;
}

export interface EvmKmsMaterial {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  keyId: string;
  address: Address;
}

function filled(value: string | undefined): string {
  return value?.trim() ?? '';
}

export function readEvmKms(env: NodeJS.ProcessEnv): EvmKmsMaterial | null {
  const present = FACILITATOR_KMS_ENV.filter((name) => filled(env[name]));
  if (present.length === 0) return null;
  const missing = FACILITATOR_KMS_ENV.filter((name) => !filled(env[name]));
  if (missing.length > 0) {
    throw new Error(`Facilitator KMS mode is missing ${missing.join(', ')}`);
  }
  const keyId = filled(env.FACILITATOR_KMS_KEY_ID);
  if (keyId.startsWith('alias/') || keyId.startsWith('arn:') || !KEY_ID.test(keyId)) {
    throw new Error('Facilitator KMS key id must be the raw key id, not an alias or ARN');
  }
  let address: Address;
  try {
    address = getAddress(filled(env.FACILITATOR_KMS_ADDRESS));
  } catch {
    throw new Error('Facilitator KMS address is not an Ethereum address');
  }
  const privateKeys = EVM_PRIVATE_KEY_ENV.filter((name) => filled(env[name]));
  if (privateKeys.length > 0) {
    throw new Error(`Facilitator KMS mode does not fall back to ${privateKeys.join(', ')}`);
  }
  for (const name of EVM_ADDRESS_ENV) {
    const configured = filled(env[name]);
    if (configured && configured.toLowerCase() !== address.toLowerCase()) {
      throw new Error(`${name} does not match FACILITATOR_KMS_ADDRESS`);
    }
  }
  return {
    accessKeyId: filled(env.FACILITATOR_KMS_ACCESS_KEY_ID),
    secretAccessKey: filled(env.FACILITATOR_KMS_SECRET_ACCESS_KEY),
    region: filled(env.FACILITATOR_KMS_REGION),
    keyId,
    address,
  };
}

let material: EvmKmsMaterial | null = null;
let cachedAccount: Account | null = null;
let kmsClient: FacilitatorKms | null = null;

export function bindEvmKms(env: NodeJS.ProcessEnv): { on: boolean; address: string } {
  material = readEvmKms(env);
  cachedAccount = null;
  kmsClient = null;
  return { on: material !== null, address: material?.address ?? '' };
}

export function evmKmsBound(): boolean {
  return material !== null;
}

export function addressFromSpki(spki: Uint8Array): Address {
  const hex = Buffer.from(spki).toString('hex');
  if (spki.length !== 88 || !hex.startsWith(SPKI_SECP256K1_PREFIX)) {
    throw new Error('Facilitator KMS public key is not secp256k1');
  }
  const point = spki.subarray(23);
  if (point[0] !== 0x04) throw new Error('Facilitator KMS public key must be uncompressed');
  secp256k1.ProjectivePoint.fromHex(point);
  const hash = keccak256(`0x${Buffer.from(point.subarray(1)).toString('hex')}`);
  return getAddress(`0x${hash.slice(-40)}`);
}

function addressFromRaw(uncompressed: Uint8Array): Address {
  const body = uncompressed[0] === 0x04 ? uncompressed.subarray(1) : uncompressed;
  const hash = keccak256(`0x${Buffer.from(body).toString('hex')}`);
  return getAddress(`0x${hash.slice(-40)}`);
}

function derToSignature(der: Uint8Array, digest: Hex, expected: Address): { r: Hex; s: Hex; yParity: 0 | 1 } {
  let normalized: ReturnType<typeof secp256k1.Signature.fromDER>;
  try {
    normalized = secp256k1.Signature.fromDER(Buffer.from(der).toString('hex')).normalizeS();
  } catch (err) {
    throw new Error(err instanceof Error ? `Facilitator KMS signature was not usable: ${err.message}` : 'Facilitator KMS signature was not usable');
  }
  const r = `0x${normalized.r.toString(16).padStart(64, '0')}` as Hex;
  const s = `0x${normalized.s.toString(16).padStart(64, '0')}` as Hex;
  for (const yParity of [0, 1] as const) {
    const got = addressFromRaw(
      secp256k1.Signature.fromCompact(`${r.slice(2)}${s.slice(2)}`).addRecoveryBit(yParity).recoverPublicKey(digest.slice(2)).toRawBytes(false),
    );
    if (got === getAddress(expected)) return { r, s, yParity };
  }
  throw new Error('Facilitator KMS signature does not recover to the expected address');
}

export function kmsViemAccount(kms: FacilitatorKms, keyId: string, address: Address): Account {
  const expected = getAddress(address);
  const signTransaction = (async (transaction: TransactionSerializable, options?: { serializer?: typeof serializeTransaction }) => {
    if (transaction.chainId == null || transaction.chainId === 0) {
      throw new Error('Facilitator KMS account refuses a transaction without chainId');
    }
    const serialize = options?.serializer ?? serializeTransaction;
    const unsigned = await serialize(transaction);
    if (!unsigned.startsWith('0x')) throw new Error('Facilitator KMS serializer did not return a transaction');
    const hash = keccak256(unsigned);
    let der: Uint8Array;
    try {
      der = await kms.sign(keyId, Uint8Array.from(Buffer.from(hash.slice(2), 'hex')));
    } catch (err) {
      throw new Error(err instanceof Error ? `Facilitator KMS sign failed: ${err.message}` : 'Facilitator KMS sign failed');
    }
    const signature = derToSignature(der, hash, expected);
    const signed = await serialize(
      transaction,
      transaction.type === 'legacy'
        ? { ...signature, v: BigInt(transaction.chainId) * 2n + 35n + BigInt(signature.yParity) }
        : signature,
    );
    const prefix = transaction.type === 'eip7702' ? '0x04' : transaction.type === 'eip1559' ? '0x02' : transaction.type === 'eip2930' ? '0x01' : null;
    if (prefix && !signed.startsWith(prefix)) {
      throw new Error(`Facilitator KMS signer did not produce a ${transaction.type} transaction`);
    }
    return signed;
  }) as NonNullable<Account['signTransaction']>;
  return toAccount({
    address: expected,
    signTransaction,
    async signMessage() {
      throw new Error('Facilitator KMS account does not sign messages');
    },
    async signTypedData() {
      throw new Error('Facilitator KMS account does not sign typed data');
    },
  });
}

export function createFacilitatorKms(source: EvmKmsMaterial): FacilitatorKms {
  const aws = new AwsClient({
    accessKeyId: source.accessKeyId,
    secretAccessKey: source.secretAccessKey,
    region: source.region,
    service: 'kms',
  });
  const endpoint = `https://kms.${source.region}.amazonaws.com/`;
  async function call<T>(action: string, body: Record<string, unknown>): Promise<T> {
    const signed = await aws.sign(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': `TrentService.${action}` },
      body: JSON.stringify(body),
    });
    const res = await fetch(signed, { signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    if (!res.ok) {
      let errType = '';
      try {
        const parsed = JSON.parse(text) as { __type?: unknown };
        if (typeof parsed.__type === 'string') errType = parsed.__type;
      } catch {
        // The body can contain a key id. Keep only the HTTP status.
      }
      throw new Error(`Facilitator KMS ${action} failed: HTTP ${res.status}${errType ? ` ${errType}` : ''}`);
    }
    return JSON.parse(text) as T;
  }
  return {
    async sign(keyId, digest) {
      if (digest.length !== 32) throw new Error('Facilitator KMS Sign requires a 32-byte digest');
      const res = await call<{ Signature?: string }>('Sign', {
        KeyId: keyId,
        Message: Buffer.from(digest).toString('base64'),
        MessageType: 'DIGEST',
        SigningAlgorithm: 'ECDSA_SHA_256',
      });
      if (!res.Signature) throw new Error('Facilitator KMS Sign returned no signature');
      return Uint8Array.from(Buffer.from(res.Signature, 'base64'));
    },
    async getPublicKey(keyId) {
      const res = await call<{ PublicKey?: string; KeySpec?: string; KeyUsage?: string }>('GetPublicKey', { KeyId: keyId });
      if (!res.PublicKey) throw new Error('Facilitator KMS GetPublicKey returned no public key');
      return {
        spki: Uint8Array.from(Buffer.from(res.PublicKey, 'base64')),
        keySpec: res.KeySpec ?? '',
        keyUsage: res.KeyUsage ?? '',
      };
    },
  };
}

async function accountFor(source: EvmKmsMaterial, kms: FacilitatorKms): Promise<Account> {
  const pub = await kms.getPublicKey(source.keyId);
  if (pub.keySpec !== 'ECC_SECG_P256K1' || pub.keyUsage !== 'SIGN_VERIFY') {
    throw new Error('Facilitator KMS key must be ECC_SECG_P256K1 SIGN_VERIFY');
  }
  const got = addressFromSpki(pub.spki);
  if (got !== source.address) {
    throw new Error(`Facilitator KMS key address ${got} does not match ${source.address}`);
  }
  return kmsViemAccount(kms, source.keyId, source.address);
}

export async function verifyFacilitatorKmsKey(): Promise<void> {
  if (!material) return;
  if (!kmsClient) kmsClient = createFacilitatorKms(material);
  cachedAccount = await accountFor(material, kmsClient);
}

export async function facilitatorEvmAccount(privateKey: string): Promise<Account> {
  if (material) {
    if (!cachedAccount) await verifyFacilitatorKmsKey();
    return cachedAccount!;
  }
  if (!privateKey) throw new Error('Facilitator private key not configured');
  return privateKeyToAccount(privateKey as Hex);
}
