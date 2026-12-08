import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak256, recoverTransactionAddress } from 'viem';
import { kmsViemAccount, readEvmKms, type FacilitatorKms } from '../evm/kmsSigner';

const SPKI_PREFIX = Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex');
const KEY = 'a31a6662-d7a2-4bfc-a4d9-f835c468dfae';

function wallet() {
  const priv = secp256k1.utils.randomPrivateKey();
  const pub = secp256k1.getPublicKey(priv, false);
  const spki = Buffer.concat([SPKI_PREFIX, Buffer.from(pub)]);
  const hash = keccak256(`0x${Buffer.from(pub.subarray(1)).toString('hex')}`);
  const address = `0x${hash.slice(-40)}` as `0x${string}`;
  return { priv, spki, address };
}

function fakeKms(one: ReturnType<typeof wallet>): FacilitatorKms & { signCalls: number } {
  return {
    signCalls: 0,
    async getPublicKey() {
      return { spki: one.spki, keySpec: 'ECC_SECG_P256K1', keyUsage: 'SIGN_VERIFY' };
    },
    async sign(_keyId, digest) {
      this.signCalls += 1;
      return Buffer.from(secp256k1.sign(digest, one.priv).toDERHex(), 'hex');
    },
  };
}

const full = (address: string) => ({
  FACILITATOR_KMS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
  FACILITATOR_KMS_SECRET_ACCESS_KEY: 'secret',
  FACILITATOR_KMS_REGION: 'us-east-1',
  FACILITATOR_KMS_KEY_ID: KEY,
  FACILITATOR_KMS_ADDRESS: address,
});

describe('facilitator EVM KMS signer', () => {
  it('stays off when no Amazon settings are present', () => {
    expect(readEvmKms({})).toBeNull();
  });

  it('rejects a partial Amazon setting', () => {
    expect(() => readEvmKms({ FACILITATOR_KMS_REGION: 'us-east-1' })).toThrow(/missing/);
  });

  it('rejects an alias or ARN key id', () => {
    expect(() => readEvmKms({ ...full('0x0000000000000000000000000000000000000001'), FACILITATOR_KMS_KEY_ID: 'alias/evm' })).toThrow(/raw key id/);
  });

  it('rejects an old private key alongside Amazon settings', () => {
    expect(() => readEvmKms({ ...full('0x0000000000000000000000000000000000000001'), RADIUS_FACILITATOR_PRIVATE_KEY: '0x11' })).toThrow(/does not fall back/);
  });

  it('rejects a per-network address that is not the Amazon address', () => {
    expect(() => readEvmKms({ ...full('0x0000000000000000000000000000000000000001'), BASE_FACILITATOR_ADDRESS: '0x0000000000000000000000000000000000000002' })).toThrow(/does not match/);
  });

  it('signs a Radius legacy transaction and a Base EIP-1559 transaction', async () => {
    const one = wallet();
    const kms = fakeKms(one);
    const account = kmsViemAccount(kms, KEY, one.address);
    const legacy = await account.signTransaction!({
      chainId: 723487,
      nonce: 1,
      gas: 21_000n,
      gasPrice: 1n,
      to: one.address,
      value: 0n,
      type: 'legacy',
    });
    expect(legacy.startsWith('0x02')).toBe(false);
    expect((await recoverTransactionAddress({ serializedTransaction: legacy as never })).toLowerCase()).toBe(one.address.toLowerCase());

    const eip1559 = await account.signTransaction!({
      chainId: 8453,
      nonce: 2,
      gas: 21_000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
      to: one.address,
      value: 0n,
      type: 'eip1559',
    });
    expect(eip1559.startsWith('0x02')).toBe(true);
    expect((await recoverTransactionAddress({ serializedTransaction: eip1559 as never })).toLowerCase()).toBe(one.address.toLowerCase());
    expect(kms.signCalls).toBe(2);
  });

  it('does not return a signature when the DER is unusable', async () => {
    const one = wallet();
    const kms = fakeKms(one);
    kms.sign = async () => {
      kms.signCalls += 1;
      return new Uint8Array([0x30, 0x00]);
    };
    const account = kmsViemAccount(kms, KEY, one.address);
    await expect(account.signTransaction!({
      chainId: 8453,
      nonce: 0,
      gas: 21_000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
      to: one.address,
      value: 0n,
      type: 'eip1559',
    })).rejects.toThrow(/not usable/);
    await expect(account.signMessage!({ message: 'nope' })).rejects.toThrow(/does not sign messages/);
    expect(kms.signCalls).toBe(1);
  });
});
