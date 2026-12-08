import { AwsClient } from 'aws4fetch';
import bs58 from 'bs58';
import nacl from 'tweetnacl';

const ED25519_SPKI_PREFIX = '302a300506032b6570032100';
const KEY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SOLANA_KMS_ENV = [
  'FACILITATOR_SOLANA_KMS_ACCESS_KEY_ID',
  'FACILITATOR_SOLANA_KMS_SECRET_ACCESS_KEY',
  'FACILITATOR_SOLANA_KMS_REGION',
  'FACILITATOR_SOLANA_KMS_KEY_ID',
  'FACILITATOR_SOLANA_KMS_ADDRESS',
] as const;

const SOLANA_PRIVATE_KEY_ENV = [
  'SOLANA_FACILITATOR_PRIVATE_KEY',
  'FACILITATOR_SOLANA_PRIVATE_KEY',
] as const;

const SOLANA_ADDRESS_ENV = [
  'SOLANA_FACILITATOR_ADDRESS',
  'FACILITATOR_SOLANA_ADDRESS',
] as const;

export interface SolanaKms {
  sign(keyId: string, message: Uint8Array): Promise<Uint8Array>;
  getPublicKey(keyId: string): Promise<{ spki: Uint8Array; keySpec: string; keyUsage: string }>;
}

export interface SolanaKmsMaterial {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  keyId: string;
  address: string;
}

export interface SolanaFeePayerSigner {
  address: string;
  signMessages(messages: { content: Uint8Array }[]): Promise<{ [address: string]: Uint8Array }[]>;
}

function filled(value: string | undefined): string {
  return value?.trim() ?? '';
}

export function readSolanaKms(env: NodeJS.ProcessEnv): SolanaKmsMaterial | null {
  const present = SOLANA_KMS_ENV.filter((name) => filled(env[name]));
  if (present.length === 0) return null;
  const missing = SOLANA_KMS_ENV.filter((name) => !filled(env[name]));
  if (missing.length > 0) {
    throw new Error(`Solana facilitator KMS mode is missing ${missing.join(', ')}`);
  }
  const keyId = filled(env.FACILITATOR_SOLANA_KMS_KEY_ID);
  if (keyId.startsWith('alias/') || keyId.startsWith('arn:') || !KEY_ID.test(keyId)) {
    throw new Error('Solana facilitator KMS key id must be the raw key id, not an alias or ARN');
  }
  const address = filled(env.FACILITATOR_SOLANA_KMS_ADDRESS);
  try {
    if (bs58.decode(address).length !== 32) throw new Error('short');
  } catch {
    throw new Error('Solana facilitator KMS address is not a Solana address');
  }
  const privateKeys = SOLANA_PRIVATE_KEY_ENV.filter((name) => filled(env[name]));
  if (privateKeys.length > 0) {
    throw new Error(`Solana facilitator KMS mode does not fall back to ${privateKeys.join(', ')}`);
  }
  for (const name of SOLANA_ADDRESS_ENV) {
    const configured = filled(env[name]);
    if (configured && configured !== address) {
      throw new Error(`${name} does not match FACILITATOR_SOLANA_KMS_ADDRESS`);
    }
  }
  return {
    accessKeyId: filled(env.FACILITATOR_SOLANA_KMS_ACCESS_KEY_ID),
    secretAccessKey: filled(env.FACILITATOR_SOLANA_KMS_SECRET_ACCESS_KEY),
    region: filled(env.FACILITATOR_SOLANA_KMS_REGION),
    keyId,
    address,
  };
}

let material: SolanaKmsMaterial | null = null;
let kmsClient: SolanaKms | null = null;
let verified = false;

export function bindSolanaKms(env: NodeJS.ProcessEnv): { on: boolean; address: string } {
  material = readSolanaKms(env);
  kmsClient = null;
  verified = false;
  return { on: material !== null, address: material?.address ?? '' };
}

export function publicKeyFromSpki(spki: Uint8Array): Uint8Array {
  const hex = Buffer.from(spki).toString('hex');
  if (!hex.startsWith(ED25519_SPKI_PREFIX) || spki.length !== ED25519_SPKI_PREFIX.length / 2 + 32) {
    throw new Error('Solana facilitator KMS public key is not Ed25519');
  }
  return spki.subarray(spki.length - 32);
}

export function solanaKmsFeePayerSigner(kms: SolanaKms, keyId: string, address: string): SolanaFeePayerSigner {
  return {
    address,
    async signMessages(messages) {
      const out = [];
      for (const message of messages) {
        const signature = await kms.sign(keyId, message.content);
        if (signature.length !== 64) throw new Error('Solana facilitator KMS signature was not 64 bytes');
        out.push(Object.freeze({ [address]: signature }));
      }
      return out;
    },
  };
}

export function createSolanaKms(source: SolanaKmsMaterial): SolanaKms {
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
        // Keep only the HTTP status. The body can contain a key id.
      }
      throw new Error(`Solana facilitator KMS ${action} failed: HTTP ${res.status}${errType ? ` ${errType}` : ''}`);
    }
    return JSON.parse(text) as T;
  }
  return {
    async sign(keyId, message) {
      const res = await call<{ Signature?: string }>('Sign', {
        KeyId: keyId,
        Message: Buffer.from(message).toString('base64'),
        MessageType: 'RAW',
        SigningAlgorithm: 'ED25519_SHA_512',
      });
      if (!res.Signature) throw new Error('Solana facilitator KMS Sign returned no signature');
      return Uint8Array.from(Buffer.from(res.Signature, 'base64'));
    },
    async getPublicKey(keyId) {
      const res = await call<{ PublicKey?: string; KeySpec?: string; KeyUsage?: string }>('GetPublicKey', { KeyId: keyId });
      if (!res.PublicKey) throw new Error('Solana facilitator KMS GetPublicKey returned no public key');
      return {
        spki: Uint8Array.from(Buffer.from(res.PublicKey, 'base64')),
        keySpec: res.KeySpec ?? '',
        keyUsage: res.KeyUsage ?? '',
      };
    },
  };
}

async function assertKeyMatches(source: SolanaKmsMaterial, kms: SolanaKms): Promise<void> {
  const pub = await kms.getPublicKey(source.keyId);
  if (pub.keyUsage !== 'SIGN_VERIFY') {
    throw new Error('Solana facilitator KMS key must be SIGN_VERIFY');
  }
  const address = bs58.encode(publicKeyFromSpki(pub.spki));
  if (address !== source.address) {
    throw new Error(`Solana facilitator KMS key address ${address} does not match ${source.address}`);
  }
}

export async function verifySolanaKmsKey(): Promise<void> {
  if (!material || verified) return;
  if (!kmsClient) kmsClient = createSolanaKms(material);
  await assertKeyMatches(material, kmsClient);
  verified = true;
}

export async function solanaFeePayerSigner(): Promise<SolanaFeePayerSigner> {
  if (!material) throw new Error('Solana facilitator KMS is not configured');
  await verifySolanaKmsKey();
  return solanaKmsFeePayerSigner(kmsClient!, material.keyId, material.address);
}

export async function signSolanaMessage(message: Uint8Array): Promise<Uint8Array> {
  const signer = await solanaFeePayerSigner();
  const [signed] = await signer.signMessages([{ content: message }]);
  const signature = signed[signer.address];
  if (!signature) throw new Error('Solana facilitator KMS signer returned no signature');
  return signature;
}

export function signatureVerifies(message: Uint8Array, signature: Uint8Array, address: string): boolean {
  return nacl.sign.detached.verify(message, signature, bs58.decode(address));
}
