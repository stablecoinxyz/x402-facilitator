import { Keypair, Transaction, SystemProgram, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { readSolanaKms, solanaKmsFeePayerSigner, signatureVerifies, type SolanaKms } from '../solana/kmsSigner';

const KEY = 'b7c1d2e3-4f50-4a61-8b72-90a1b2c3d4e5';

function wallet() {
  const pair = nacl.sign.keyPair();
  return { secret: pair.secretKey, publicKey: pair.publicKey, address: bs58.encode(pair.publicKey) };
}

function fakeKms(one: ReturnType<typeof wallet>): SolanaKms & { calls: number } {
  return {
    calls: 0,
    async getPublicKey() {
      return { spki: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(one.publicKey)]), keySpec: 'ECC_NIST_EDWARDS25519', keyUsage: 'SIGN_VERIFY' };
    },
    async sign(_keyId, message) {
      this.calls += 1;
      return nacl.sign.detached(message, one.secret);
    },
  };
}

const full = (address: string) => ({
  FACILITATOR_SOLANA_KMS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
  FACILITATOR_SOLANA_KMS_SECRET_ACCESS_KEY: 'secret',
  FACILITATOR_SOLANA_KMS_REGION: 'us-east-1',
  FACILITATOR_SOLANA_KMS_KEY_ID: KEY,
  FACILITATOR_SOLANA_KMS_ADDRESS: address,
});

describe('facilitator Solana KMS signer', () => {
  it('stays off when no Amazon settings are present', () => {
    expect(readSolanaKms({})).toBeNull();
  });

  it('rejects a partial Amazon setting', () => {
    expect(() => readSolanaKms({ FACILITATOR_SOLANA_KMS_REGION: 'us-east-1' })).toThrow(/missing/);
  });

  it('rejects an old private key alongside Amazon settings', () => {
    const one = wallet();
    expect(() => readSolanaKms({ ...full(one.address), SOLANA_FACILITATOR_PRIVATE_KEY: 'secret' })).toThrow(/does not fall back/);
  });

  it('rejects a configured address that is not the Amazon address', () => {
    const one = wallet();
    const other = wallet();
    expect(() => readSolanaKms({ ...full(one.address), SOLANA_FACILITATOR_ADDRESS: other.address })).toThrow(/does not match/);
  });

  it('signs a fee-payer message the cluster can verify', async () => {
    const one = wallet();
    const kms = fakeKms(one);
    const signer = solanaKmsFeePayerSigner(kms, KEY, one.address);
    const message = Buffer.from('fee payer message');
    const [signed] = await signer.signMessages([{ content: message }]);
    const signature = signed[one.address];
    expect(signatureVerifies(message, signature, one.address)).toBe(true);
    expect(kms.calls).toBe(1);
  });

  it('attaches a legacy transaction signature', async () => {
    const one = wallet();
    const kms = fakeKms(one);
    const signer = solanaKmsFeePayerSigner(kms, KEY, one.address);
    const payer = new PublicKey(one.address);
    const transaction = new Transaction().add(SystemProgram.transfer({
      fromPubkey: payer,
      toPubkey: payer,
      lamports: 1,
    }));
    transaction.recentBlockhash = '11111111111111111111111111111111';
    transaction.feePayer = payer;
    const message = transaction.serializeMessage();
    const [signed] = await signer.signMessages([{ content: message }]);
    transaction.addSignature(payer, Buffer.from(signed[one.address]));
    expect(transaction.verifySignatures()).toBe(true);
  });
});
