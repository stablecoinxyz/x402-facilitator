import { Request, Response } from 'express';
import { createWalletClient, createPublicClient, http, encodeFunctionData } from 'viem';
import { facilitatorEvmAccount } from '../evm/kmsSigner';
import type { Logger } from 'pino';
import { config, getSolanaSvmNetwork, isSolanaSvmExactEnabled, resolveToken, toCaip2Network, isSuiExactEnabled, isSuiNetworkServed } from '../config';
import { settleSolanaPayment } from '../solana/settle';
import { verifySolanaPayment } from '../solana/verify';
import { settleCasperPayment } from '../casper/settle';
import { casperAsset, verifyCasperPayment } from '../casper/verify';
import { isCasperNetwork } from '../casper/networks';
import { getExactSvmScheme } from '../solana/svm-exact';
import { getExactSuiScheme, isAllowedSuiAsset, suiAcceptanceBindsRequirements, suiChainVerdict, suiEffectsVerdict, suiMessageNeedsRedaction } from '../sui/sui-exact';
import { getSuiSettlementLedger } from '../sui/settlement-ledger';
import { nonceTracker } from '../protection/nonce-tracker';
import { settleTotal, settleDuration } from '../lib/metrics';
import { settlementQueue } from '../lib/settlement-queue';
import { parseAmount } from '../lib/amount';
import { resolveEvmFacilitatorAddress } from './verify';
import logger from '../lib/logger';
import { parsePermit2, verifyPermit2Signature, verifySponsorSignature, proxyAbi, X402_PERMIT2_PROXY, PERMIT2_ADDRESS, checkPermit2TimeWindow, permit2NonceBitmapAbi, permit2NonceWord, permit2NonceUsed } from '../evm/permit2';
import { selectsEip3009, eip3009Abi, transferWithAuthorizationArgs, EIP3009_NONCE_ALREADY_USED, checkEip3009TimeWindow } from '../evm/eip3009';
import { checkEip3009Offline, checkEip3009Chain, receiptHasTransfer, eip3009Client } from '../evm/eip3009-check';
import { pendingSettlements, pendingSettlementKey, PENDING_SETTLEMENT_TTL_MS } from '../protection/pending-settlement-store';
import { reconcilePending, recordPendingAndThrow, pendingError, revertedError } from '../evm/pending-reconcile';

/**
 * An EIP-3009 authorization must stay valid this long for /settle to broadcast it.
 * Matches upstream `@x402/evm` (`validBefore < now + 6` is refused). The stock client
 * sets `validBefore = now + maxTimeoutSeconds`, so a larger margin would refuse every
 * payment from a seller whose timeout is at or below it. A transaction that still
 * lands after `validBefore` reverts on chain and is answered with its hash.
 */
const EIP3009_SETTLE_MARGIN_SECONDS = 6n;

/**
 * Solana settlements share one serialization queue. Unlike EVM there is no
 * per-wallet nonce to protect; the queue exists so the replay check and the
 * settlement that follows it cannot interleave with a duplicate request.
 */
const SOLANA_SETTLE_QUEUE_KEY = 'solana-facilitator';

type SettlementMode = 'real' | 'simulated' | 'disabled';

/** The ledger's `owner` is the request id, which a client may supply; bound it. */
const LEDGER_OWNER_MAX_LENGTH = 128;

/** Sui failure reasons counted under their own metric label rather than `failed`. */
const SUI_METRIC_REASONS = new Set(['duplicate_settlement', 'settlement_pending', 'sui_durability_unavailable']);

/**
 * A ledger write after the scheme ran. It must never throw into the route's
 * catch-all: that answers `transaction: ""`, which after a broadcast tells the
 * payer nothing happened. A failed write leaves the record as it was, which
 * fails safe (repeats answer pending until the chain pre-check resolves them,
 * or the record expires).
 */
async function ledgerWrite(log: Logger, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (err) {
    log.error({ code: (err as { code?: string }).code }, 'Sui settlement ledger write failed; record left as it was');
  }
}

/**
 * Whether this process may move money, and how. EVERY chain must resolve it
 * here rather than reading the environment itself.
 *
 * They diverged once, and it reached production: the Solana branch returned
 * before the EVM branch's gate, so a deployment with ENABLE_REAL_SETTLEMENT
 * unset refused EVM settlements — correctly — while still executing real SPL
 * transfers. A kill switch that covers one of two chains reads as a kill switch
 * and is not one.
 */
export function resolveSettlementMode(): SettlementMode {
  if (process.env.ENABLE_REAL_SETTLEMENT === 'true') return 'real';
  if (process.env.ALLOW_SIMULATED_SETTLEMENT === 'true') return 'simulated';
  return 'disabled';
}

/**
 * Payment Settlement Handler - x402 V2 Exact
 *
 * Executes on-chain transfers for multiple networks:
 *
 * - Solana: Delegated SPL token transfer (handled by solana/settle.ts)
 *   Facilitator executes transfer as delegate: Agent → Merchant
 *
 * - Base/Radius: EIP-3009 `transferWithAuthorization` on the token (method "eip3009"
 *   or absent), or Permit2 via the canonical x402 proxy (method "permit2").
 *   The facilitator calls settle() / settleWithPermit() on the proxy, which
 *   enforces the signed witness recipient. Legacy ERC-2612 EVM authorizations
 *   are rejected; the permit() + transferFrom() code further down is currently
 *   unreachable.
 *   Tokens flow: Payer → Merchant (facilitator never holds funds)
 *
 * All settlement methods maintain non-custodial properties - the facilitator
 * never holds customer funds.
 */

/** Parse CAIP-2 network identifier to extract chain ID, e.g. "eip155:8453" → 8453 */
function parseEvmChainId(network: string): number | null {
  const match = network.match(/^eip155:(\d+)$/);
  return match ? parseInt(match[1], 10) : null;
}

function sameEvmAddress(a: unknown, b: unknown): boolean {
  return typeof a === 'string' && typeof b === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) && a.toLowerCase() === b.toLowerCase();
}

/** Resolve CAIP-2 network string to chain config + credentials */
function resolveEvmNetwork(network: string): any {
  const chainId = parseEvmChainId(network);
  if (chainId === null) return null;

  if (chainId === config.baseChainId) {
    return {
      label: 'Base Mainnet',
      chainId: config.baseChainId,
      rpcUrl: config.baseRpcUrl,
      sbcTokenAddress: config.baseSbcTokenAddress,
      decimals: config.baseSbcDecimals,
      privateKey: config.baseFacilitatorPrivateKey,
      testnet: false,
    };
  }
  if (chainId === config.baseSepoliaChainId) {
    return {
      label: 'Base Sepolia',
      chainId: config.baseSepoliaChainId,
      rpcUrl: config.baseSepoliaRpcUrl,
      sbcTokenAddress: config.baseSepoliaSbcTokenAddress,
      decimals: config.baseSepoliaSbcDecimals,
      privateKey: config.baseSepoliaFacilitatorPrivateKey,
      testnet: true,
    };
  }
  if (chainId === config.radiusChainId || chainId === 723487) {
    return {
      label: 'Radius Mainnet',
      chainId: config.radiusChainId,
      rpcUrl: config.radiusRpcUrl,
      sbcTokenAddress: config.radiusSbcTokenAddress,
      decimals: config.radiusSbcDecimals,
      privateKey: config.radiusFacilitatorPrivateKey,
      testnet: false,
    };
  }
  if (chainId === config.radiusTestnetChainId) {
    return {
      label: 'Radius Testnet',
      chainId: config.radiusTestnetChainId,
      rpcUrl: config.radiusTestnetRpcUrl,
      sbcTokenAddress: config.radiusTestnetSbcTokenAddress,
      decimals: config.radiusTestnetSbcDecimals,
      privateKey: config.radiusTestnetFacilitatorPrivateKey,
      testnet: true,
    };
  }
  return null;
}

/**
 * Detect whether an incoming paymentPayload is v1 (flat) or v2 (envelope).
 */
function isV1Payload(payload: any): boolean {
  return payload && !payload.accepted;
}

/**
 * Normalize a v1 flat payload into v2 envelope format for settlement.
 */
function normalizeV1ToV2(payload: any, requirements: any): any {
  const network = requirements?.network || 'unknown';
  const scheme = requirements?.scheme || 'exact';

  // Casper payloads are not Solana payloads; preserve mechanism-specific fields.
  if (isCasperNetwork(toCaip2Network(network))) {
    return { x402Version: 1, accepted: { scheme, network }, payload: { ...payload }, extensions: {} };
  }

  const isSolana = network?.startsWith('solana:') ||
    (payload.from && !payload.from.startsWith('0x'));

  if (isSolana) {
    return {
      x402Version: 1,
      accepted: { scheme, network },
      payload: {
        from: payload.from,
        to: payload.to,
        amount: payload.amount,
        nonce: payload.nonce,
        deadline: payload.deadline,
        signature: payload.signature,
      },
      extensions: {},
    };
  }

  const auth = payload.authorization || {
    from: payload.from,
    to: payload.to,
    value: payload.value,
    validAfter: payload.validAfter || '0',
    validBefore: payload.validBefore || payload.deadline,
    nonce: payload.nonce,
  };

  return {
    x402Version: 1,
    accepted: { scheme, network },
    payload: {
      signature: payload.signature,
      authorization: auth,
    },
    extensions: {},
  };
}

/**
 * Normalize paymentRequirements: accept both v2 `amount` and v1 `maxAmountRequired`.
 */
function normalizeRequirements(req: any): any {
  if (!req) return req;
  const normalized = { ...req };
  if (normalized.amount === undefined && normalized.maxAmountRequired !== undefined) {
    normalized.amount = normalized.maxAmountRequired;
  }
  return normalized;
}

export async function settlePayment(req: Request, res: Response) {
  const log: Logger = res.locals.log || logger;
  const startTime = process.hrtime.bigint();
  let network = 'unknown';

  try {
    let { paymentPayload, paymentRequirements } = req.body;
    const isV1 = isV1Payload(paymentPayload);

    log.info({ action: 'settle', x402Version: isV1 ? 1 : 2 }, 'Settle request received');

    if (!paymentPayload) {
      log.warn({ action: 'settle' }, 'Missing paymentPayload');
      settleTotal.inc({ network, result: 'bad_request' });
      return res.status(400).json({
        success: false,
        payer: 'unknown',
        transaction: '',
        network: 'unknown',
        errorReason: 'Missing paymentPayload',
      });
    }

    // Normalize v1 → v2 internally
    if (isV1) {
      paymentPayload = normalizeV1ToV2(paymentPayload, paymentRequirements);
    }
    paymentRequirements = normalizeRequirements(paymentRequirements);

    // v1 clients send plain names ("base"); everything downstream expects CAIP-2.
    network = toCaip2Network(paymentPayload.accepted?.network);
    const scheme = paymentPayload.accepted?.scheme;

    log.debug({ scheme, network }, 'Payment details');

    // Verify scheme is "exact"
    if (scheme !== 'exact') {
      log.warn({ scheme, network }, 'Unsupported payment scheme');
      settleTotal.inc({ network, result: 'failed' });
      return res.json({
        success: false,
        payer: paymentPayload.payload?.authorization?.from || 'unknown',
        transaction: '',
        network: network || 'unknown',
        errorReason: 'unsupported_scheme'
      });
    }

    // Reject zero-requirement and self-directed payments (EVM + Solana) before any on-chain work.
    // A zero maxAmountRequired lets a caller force useless 0-value settlements;
    // from==payTo is a self-transfer that only wastes facilitator gas.
    const reqAmount = paymentRequirements?.amount ?? '0';
    const payFrom = paymentPayload.payload?.authorization?.from ?? paymentPayload.payload?.from;
    if (parseAmount(reqAmount) <= 0n) {
      log.warn({ payer: payFrom ?? 'unknown', network, errorReason: 'invalid_amount' }, 'Zero-value settlement rejected');
      settleTotal.inc({ network, result: 'failed' });
      return res.json({ success: false, payer: payFrom ?? 'unknown', transaction: '', network, errorReason: 'invalid_amount' });
    }
    if (payFrom && paymentRequirements?.payTo && payFrom.toLowerCase() === String(paymentRequirements.payTo).toLowerCase()) {
      log.warn({ payer: payFrom, network, errorReason: 'invalid_self_payment' }, 'Self-payment settlement rejected');
      settleTotal.inc({ network, result: 'failed' });
      return res.json({ success: false, payer: payFrom, transaction: '', network, errorReason: 'invalid_self_payment' });
    }

    // Route by network — Solana uses CAIP-2 "solana:..." prefix
    if (network?.startsWith('solana:')) {
      log.debug({ network }, 'Solana settlement (delegated transfer)');

      if (typeof paymentPayload.payload?.transaction === 'string') {
        const configuredNetwork = getSolanaSvmNetwork();
        if (!isSolanaSvmExactEnabled() || network !== configuredNetwork?.caip2) {
          settleTotal.inc({ network, result: 'solana_svm_exact_disabled' });
          return res.json({ success: false, payer: 'unknown', transaction: '', network, errorReason: 'solana_svm_exact_disabled' });
        }
        const solanaMode = resolveSettlementMode();
        if (solanaMode === 'disabled') {
          settleTotal.inc({ network, result: 'settlement_disabled' });
          return res.json({ success: false, payer: 'unknown', transaction: '', network, errorReason: 'settlement_disabled' });
        }
        try {
          const svm = await getExactSvmScheme();
          const verified = await svm.verify(paymentPayload, paymentRequirements);
          if (!verified.isValid) {
            settleTotal.inc({ network, result: 'failed' });
            return res.json({ success: false, payer: verified.payer || 'unknown', transaction: '', network, errorReason: verified.invalidReason || 'invalid_payment' });
          }
          if (solanaMode === 'simulated') {
            res.set('X-Settlement-Mode', 'simulated');
            return res.json({ success: true, payer: verified.payer || 'unknown', transaction: `SIMULATED${Date.now()}`, network });
          }
          const settled = await svm.settle(paymentPayload, paymentRequirements);
          settleTotal.inc({ network, result: settled.success ? 'success' : 'failed' });
          return res.json(settled);
        } catch (error: any) {
          log.warn({ err: error, network }, 'SVM Exact settlement rejected');
          settleTotal.inc({ network, result: 'failed' });
          return res.json({ success: false, payer: 'unknown', transaction: '', network, errorReason: 'invalid_exact_svm_payload' });
        }
      }

      // /settle validates the payment itself. It cannot lean on /verify: the spec
      // defines flows (upfront, escrow) where /verify never runs, and even in the
      // default flow the two are separate requests with nothing linking them.
      // The EVM branch below re-checks signature and deadline for the same reason.
      // Without this, an unsigned payload naming any payer who has delegated to the
      // facilitator moves their tokens to an attacker-chosen recipient.
      const verification = await verifySolanaPayment(paymentPayload.payload, paymentRequirements, log);
      if (!verification.isValid) {
        log.warn({ payer: verification.payer, network, errorReason: verification.invalidReason }, 'Solana settlement rejected');
        settleTotal.inc({ network, result: 'failed' });
        recordDuration(startTime, network);
        return res.json({
          success: false,
          payer: verification.payer,
          transaction: '',
          network,
          errorReason: verification.invalidReason ?? 'invalid_payment',
        });
      }

      const solanaOwner: string = paymentPayload.payload.from;
      const solanaSignature: string = paymentPayload.payload.signature;

      // Replay protection. Unlike ERC-2612 there is no on-chain nonce for the chain
      // to consume, so a captured valid payload stays replayable until its deadline.
      //
      // Keyed on the SIGNATURE, not the nonce. The nonce is a client-chosen string
      // that nothing forces to be unique, so keying on it would make a second,
      // genuinely different payment reusing the same nonce look like a replay — and
      // hand its merchant the first payment's transaction hash. Ed25519 signs
      // from|to|amount|nonce|deadline, so an identical payload reproduces the same
      // signature and any changed field produces a different one.
      //
      // Serialized so a concurrent duplicate cannot clear the replay check before the
      // first settlement has recorded itself. One shared queue rather than one per
      // payer: SettlementQueue never evicts a queue once created, so a per-payer key
      // would grow without bound, and it lowercases its key, which would merge
      // distinct base58 payers regardless. Solana settlement volume does not need
      // the parallelism.
      type SolanaOutcome = {
        replayed: boolean;
        simulated: boolean;
        result: { success: boolean; payer: string; transaction: string; network: string; errorReason?: string };
      };

      const solanaMode = resolveSettlementMode();
      if (solanaMode === 'disabled') {
        log.error({ payer: solanaOwner, network, errorReason: 'settlement_disabled' }, 'Settlement refused: ENABLE_REAL_SETTLEMENT is not "true" and ALLOW_SIMULATED_SETTLEMENT is not set');
        settleTotal.inc({ network, result: 'settlement_disabled' });
        recordDuration(startTime, network);
        return res.json({
          success: false,
          payer: solanaOwner,
          transaction: '',
          network,
          errorReason: 'settlement_disabled',
        });
      }

      // A signed SPL delegated-transfer message has no nonce that the token
      // program consumes.  The in-memory replay record below makes ordinary
      // retries within one process safe, but cannot prove what happened after
      // a process restart or an uncertain broadcast.  Never turn that into a
      // real payment until the durable, shared authorization ledger described
      // in docs/security-assessment-2026-09-17.md is installed.  Simulated
      // settlement remains available for the demo because it cannot move
      // funds.
      if (solanaMode === 'real') {
        log.error({ payer: solanaOwner, network, errorReason: 'solana_durability_unavailable' }, 'Real Solana settlement refused: durable replay ledger is not configured');
        settleTotal.inc({ network, result: 'solana_durability_unavailable' });
        recordDuration(startTime, network);
        return res.json({
          success: false,
          payer: solanaOwner,
          transaction: '',
          network,
          errorReason: 'solana_durability_unavailable',
        });
      }

      const outcome: SolanaOutcome = await settlementQueue.enqueue(SOLANA_SETTLE_QUEUE_KEY, async () => {
        const previous = nonceTracker.getSettled(network, solanaOwner, solanaSignature);
        if (previous) {
          return {
            replayed: true,
            simulated: previous.simulated === true,
            result: { success: true, payer: previous.payer, transaction: previous.txHash, network: previous.network },
          };
        }

        if (solanaMode === 'simulated') {
          // Nothing is sent to any chain. The signature is fabricated, and the
          // response carries X-Settlement-Mode so it can never pass for real.
          const fakeSignature = `SIMULATED${Math.random().toString(36).slice(2)}${Date.now()}`;
          log.warn({ payer: solanaOwner, network, mode: 'simulated' }, 'Simulated Solana settlement: no on-chain transaction');
          nonceTracker.markSettled(network, solanaOwner, solanaSignature, {
            txHash: fakeSignature,
            payer: solanaOwner,
            network,
            simulated: true,
          });
          return {
            replayed: false,
            simulated: true,
            result: { success: true, payer: solanaOwner, transaction: fakeSignature, network },
          };
        }

        const settled = await settleSolanaPayment(paymentPayload.payload, log);
        if (settled.success) {
          nonceTracker.markSettled(network, solanaOwner, solanaSignature, {
            txHash: settled.transaction,
            payer: settled.payer,
            network: settled.network,
          });
        }
        return { replayed: false, simulated: false, result: settled };
      });

      if (outcome.simulated) res.set('X-Settlement-Mode', 'simulated');

      if (outcome.replayed) {
        log.info({ payer: solanaOwner, network, nonce: paymentPayload.payload.nonce, txHash: outcome.result.transaction }, 'Idempotent replay — returning original settlement');
        settleTotal.inc({ network, result: 'replay' });
      } else {
        settleTotal.inc({ network, result: outcome.result.success ? 'success' : 'failed' });
        log.info({ action: 'settle', network, success: outcome.result.success, payer: outcome.result.payer, txHash: outcome.result.transaction }, 'Settle complete');
      }
      recordDuration(startTime, network);
      return res.json(outcome.result);
    }

    // Route by network — Casper uses CAIP-2 "casper:..." prefix.
    //
    // Settlement is executed by the Casper facilitator service, which submits a
    // CEP-18 transfer_with_authorization; the token contract consumes the signed
    // nonce on chain, so a replayed payload cannot move funds twice.
    if (isCasperNetwork(network)) {
      const payer = paymentPayload.payload?.from || 'unknown';
      // Match /supported: both the facilitator and this network's contract are required.
      if (!config.casperFacilitatorAddress || !casperAsset(network)) {
        log.warn({ payer, network }, 'Casper network is not configured');
        settleTotal.inc({ network, result: 'failed' });
        recordDuration(startTime, network);
        return res.json({ success: false, payer, transaction: '', network, errorReason: 'invalid_network' });
      }
      const casperMode = resolveSettlementMode();
      if (casperMode === 'disabled') {
        log.error({ payer, network, errorReason: 'settlement_disabled' }, 'Settlement refused: ENABLE_REAL_SETTLEMENT is not "true" and ALLOW_SIMULATED_SETTLEMENT is not set');
        settleTotal.inc({ network, result: 'settlement_disabled' });
        recordDuration(startTime, network);
        return res.json({ success: false, payer, transaction: '', network, errorReason: 'settlement_disabled' });
      }
      if (casperMode === 'simulated') {
        // Simulated mode must not forward to the facilitator service, which
        // settles for real. Verify is the read-only half.
        const verified = await verifyCasperPayment(paymentPayload.payload, paymentRequirements, network, log);
        if (!verified.isValid) {
          settleTotal.inc({ network, result: 'failed' });
          recordDuration(startTime, network);
          return res.json({ success: false, payer: verified.payer, transaction: '', network, errorReason: verified.invalidReason || 'invalid_payment' });
        }
        res.set('X-Settlement-Mode', 'simulated');
        settleTotal.inc({ network, result: 'simulated' });
        recordDuration(startTime, network);
        return res.json({ success: true, payer: verified.payer, transaction: `SIMULATED${Date.now()}`, network });
      }
      log.debug({ network }, 'Casper settlement (wCSPR CEP-18 transfer)');
      const result = await settleCasperPayment(paymentPayload.payload, paymentRequirements, network, log);
      // settlement_pending is alerted on; a plain failure is not.
      settleTotal.inc({ network, result: result.success ? 'success' : result.errorReason === 'settlement_pending' ? 'settlement_pending' : 'failed' });
      recordDuration(startTime, network);
      log.info({ action: 'settle', network, success: result.success, payer: result.payer, txHash: result.transaction }, 'Settle complete');
      return res.json(result);
    }

    // Route by network — Sui uses CAIP-2 "sui:..." prefix.
    //
    // Settle is self-sufficient per #3081: the scheme re-runs the offline
    // checks, enforces the epoch window, claims the digest, submits, and checks
    // the executed effects. It is deliberately NOT preceded by verify() — the
    // protocol defines settle that way, and the extra simulate would diverge
    // from the reference implementation without changing what the caller sees.
    //
    // Dedup is the durable Sui settlement ledger (`settlement-ledger.ts`), not
    // nonceTracker and not the scheme's own claim store: the record is keyed on
    // (network, digest), shared across machines and restarts, and never released
    // once the bytes may have been broadcast. A repeat answers
    // `duplicate_settlement` once executed — unlike the EVM path, which replays
    // its original success.
    if (network?.startsWith('sui:')) {
      log.debug({ network }, 'Sui settlement');
      if (!isSuiExactEnabled() || !isSuiNetworkServed(network)) {
        settleTotal.inc({ network, result: 'sui_exact_disabled' });
        return res.json({ success: false, payer: 'unknown', transaction: '', network, errorReason: 'sui_exact_disabled' });
      }
      // Envelope binding, as in /verify: the acceptance must be the offer the
      // requirements state. The signed bytes fix the transfer; this stops a
      // caller that inspects `accepted` from being told a different offer was
      // settled than the one that was.
      if (!suiAcceptanceBindsRequirements(paymentPayload.accepted, paymentRequirements)) {
        log.warn({ network }, 'Sui acceptance does not bind the payment requirements');
        settleTotal.inc({ network, result: 'failed' });
        recordDuration(startTime, network);
        return res.json({ success: false, payer: 'unknown', transaction: '', network, errorReason: 'invalid_payload' });
      }
      if (!isAllowedSuiAsset(network, paymentRequirements?.asset)) {
        log.warn({ network, asset: paymentRequirements?.asset }, 'Sui asset is not one this facilitator serves');
        settleTotal.inc({ network, result: 'failed' });
        recordDuration(startTime, network);
        return res.json({ success: false, payer: 'unknown', transaction: '', network, errorReason: 'unsupported_asset' });
      }
      const suiMode = resolveSettlementMode();
      if (suiMode === 'disabled') {
        log.error({ network, errorReason: 'settlement_disabled' }, 'Settlement refused: ENABLE_REAL_SETTLEMENT is not "true" and ALLOW_SIMULATED_SETTLEMENT is not set');
        settleTotal.inc({ network, result: 'settlement_disabled' });
        recordDuration(startTime, network);
        return res.json({ success: false, payer: 'unknown', transaction: '', network, errorReason: 'settlement_disabled' });
      }
      try {
        const sui = getExactSuiScheme();
        if (suiMode === 'simulated') {
          // Simulated mode must not submit. Verify is the read-only half of the
          // scheme, so the caller still learns whether the payload would settle.
          const verified = await sui.verify(paymentPayload, paymentRequirements);
          if (!verified.isValid) {
            settleTotal.inc({ network, result: 'failed' });
            recordDuration(startTime, network);
            return res.json({ success: false, payer: verified.payer || 'unknown', transaction: '', network, errorReason: verified.invalidReason || 'invalid_payment' });
          }
          res.set('X-Settlement-Mode', 'simulated');
          settleTotal.inc({ network, result: 'simulated' });
          recordDuration(startTime, network);
          return res.json({ success: true, payer: verified.payer || 'unknown', transaction: `SIMULATED${Date.now()}`, network });
        }

        // The ledger is the replay guard; the chain is the authority behind it.
        // The ledger is shared by every machine and survives a deploy, but its
        // records expire, and a fullnode answers a re-submitted, executed
        // transaction with its cached effects as if it were new. So an
        // executed-and-successful digest is refused here first, whatever the
        // ledger holds.
        const verdict = await suiChainVerdict(paymentPayload.payload?.transaction, network);
        if (verdict?.state === 'executed' && verdict.succeeded) {
          log.warn({ network, digest: verdict.digest }, 'Sui transaction already executed on chain; refusing to report a second success');
          settleTotal.inc({ network, result: 'duplicate_settlement' });
          recordDuration(startTime, network);
          return res.json({
            success: false,
            payer: verdict.sender || 'unknown',
            transaction: verdict.digest,
            network,
            errorReason: 'duplicate_settlement',
            errorMessage: `transaction ${verdict.digest} is already executed on chain`,
          });
        }
        // Without a digest there is no ledger key, so nothing may be submitted.
        if (!verdict) {
          settleTotal.inc({ network, result: 'failed' });
          recordDuration(startTime, network);
          return res.json({ success: false, payer: 'unknown', transaction: '', network, errorReason: 'invalid_exact_sui_payload_transaction_could_not_be_decoded' });
        }
        const digest = verdict.digest;
        const payer = verdict.sender || 'unknown';
        const reply = (answer: Record<string, unknown>) => {
          const body = { ...answer };
          // Transport and node text never reaches a caller: it can carry the
          // gRPC endpoint, which carries the provider key on most providers.
          if (suiMessageNeedsRedaction(body.errorReason)) {
            log.warn({ network, errorReason: body.errorReason, detail: body.errorMessage }, 'Sui settlement detail withheld from the caller');
            body.errorMessage = 'the Sui network did not complete the settlement; see the facilitator log';
          }
          const ok = body.success === true;
          const reason = String(body.errorReason ?? '');
          settleTotal.inc({ network, result: ok ? 'success' : SUI_METRIC_REASONS.has(reason) ? reason : 'failed' });
          recordDuration(startTime, network);
          log.info({ action: 'settle', network, success: ok, transaction: body.transaction, errorReason: body.errorReason }, 'Settle complete');
          return res.json(body);
        };
        const pending = (message: string) =>
          reply({ success: false, payer, transaction: digest, network, errorReason: 'settlement_pending', errorMessage: message });

        // Real settlement needs the durable ledger. Without it the only guard
        // would be per-process, which is the defect the ledger fixes.
        const ledger = getSuiSettlementLedger();
        const durabilityUnavailable = (err?: unknown) => {
          // Redis errors embed the URL, which carries the password: log the code only.
          log.error({ network, digest, code: (err as { code?: string } | undefined)?.code, errorReason: 'sui_durability_unavailable' }, 'Real Sui settlement refused: settlement ledger unavailable');
          return reply({ success: false, payer, transaction: '', network, errorReason: 'sui_durability_unavailable' });
        };
        if (!ledger) return durabilityUnavailable();
        const key = { network, digest };
        let claimed: boolean;
        try {
          claimed = await ledger.claim(key, String(res.locals.requestId ?? '').slice(0, LEDGER_OWNER_MAX_LENGTH));
        } catch (err) {
          return durabilityUnavailable(err);
        }
        if (!claimed) {
          let existing;
          try {
            existing = await ledger.get(key);
          } catch (err) {
            return durabilityUnavailable(err);
          }
          if (existing?.state === 'executed') {
            return reply({ success: false, payer, transaction: digest, network, errorReason: 'duplicate_settlement', errorMessage: `transaction ${digest} is already executed on chain` });
          }
          if (verdict.state === 'executed') {
            // Confirmed on-chain failure: no funds moved, so the record no
            // longer protects anything and the payer may sign again.
            await ledgerWrite(log, () => ledger.release(key));
            return reply({ success: false, payer, transaction: digest, network, errorReason: 'transaction_failed', errorMessage: `transaction ${digest} failed on chain` });
          }
          return pending('another settle of this transaction is in progress or unresolved; reconcile the digest before a new authorization');
        }

        // From here this request owns the record. Every path below leaves it in
        // exactly one state: released (nothing was broadcast, or the chain
        // confirms the transaction failed), `broadcast` (outcome unknown), or
        // `executed` (final).
        let settled: Awaited<ReturnType<typeof sui.settle>>;
        try {
          settled = await sui.settle(paymentPayload, paymentRequirements);
        } catch (err) {
          // The scheme answers every failure it observes itself; a throw is pre-broadcast.
          await ledgerWrite(log, () => ledger.release(key));
          throw err;
        }

        if (settled.success) {
          await ledgerWrite(log, () => ledger.mark(key, 'executed'));
          return reply({ ...settled, transaction: settled.transaction || digest });
        }

        // The scheme's failures before submit go through its `failure()`
        // helper and carry `transaction: ""`; every failure from its submit
        // path — after the bytes were sent — carries the digest. That is the
        // only signal of whether THIS request broadcast, and it decides whether
        // a chain success is ours (success) or someone else's (duplicate).
        const broadcastByUs = settled.transaction !== '';

        if (!broadcastByUs && settled.errorReason === 'duplicate_settlement') {
          // The scheme's own guard is pass-through, so this is not expected; if
          // an upstream change makes it reachable, keep the record (the scheme
          // believes the bytes were settled) and never answer without the hash.
          return reply({ ...settled, transaction: digest });
        }
        if (!broadcastByUs && settled.errorReason !== 'transaction_failed') {
          await ledgerWrite(log, () => ledger.release(key));
          return reply(settled);
        }

        if (broadcastByUs && settled.errorReason !== 'transaction_failed') {
          // `settlement_effects_mismatch`: executed on chain, wrong effects.
          // Final either way; never re-reportable as a success.
          await ledgerWrite(log, () => ledger.mark(key, 'executed'));
          return reply(settled);
        }

        // `transaction_failed`: the scheme could not tell what happened. The
        // chain decides. "Not found" is not proof nothing was broadcast (a lost
        // receipt and an unindexed transaction answer the same), so only an
        // executed transaction is decisive.
        if (broadcastByUs) await ledgerWrite(log, () => ledger.mark(key, 'broadcast'));
        const after = await suiChainVerdict(paymentPayload.payload?.transaction, network);
        if (after?.state === 'executed' && after.succeeded) {
          if (!broadcastByUs) {
            log.warn({ network, digest }, 'Sui transaction executed on chain by another submitter');
            await ledgerWrite(log, () => ledger.mark(key, 'executed'));
            return reply({ ...settled, transaction: digest, errorReason: 'duplicate_settlement', errorMessage: `transaction ${digest} is already executed on chain; do not re-authorize` });
          }
          const effects = suiEffectsVerdict(after.balanceChanges, paymentRequirements);
          if (effects.kind === 'unreadable') {
            return pending('the transaction executed and its balance changes are not yet readable; reconcile the digest before a new authorization');
          }
          await ledgerWrite(log, () => ledger.mark(key, 'executed'));
          if (effects.kind === 'mismatch') {
            return reply({ success: false, payer, transaction: digest, network, errorReason: 'settlement_effects_mismatch', errorMessage: effects.message });
          }
          log.warn({ network, digest }, 'Sui receipt was lost after broadcast; chain shows this request\'s transaction executed with the expected effects');
          return reply({ success: true, payer, transaction: digest, network });
        }
        if (after?.state === 'executed') {
          // Confirmed on-chain failure: terminal, no funds moved, payer may retry.
          await ledgerWrite(log, () => ledger.release(key));
          return reply({ ...settled, transaction: digest });
        }
        // Absent or unreadable.
        if (!broadcastByUs) {
          // Nothing left this process, so the record protects nothing: release it
          // and let a retry submit the same bytes. Still pending rather than
          // terminal — a retry of the same bytes is safe, a new authorization is not.
          await ledgerWrite(log, () => ledger.release(key));
        }
        log.warn({ network, digest, state: after?.state ?? 'unread', broadcastByUs }, 'Sui settlement outcome not confirmed; reporting pending');
        return pending('the transaction may have been broadcast and its outcome is not yet known; reconcile the digest before a new authorization');
      } catch (suiErr) {
        // The scheme answers every failure it can observe itself, carrying the
        // digest when a transaction was broadcast. A throw that reaches here is
        // therefore pre-broadcast, so an empty `transaction` is accurate.
        log.warn({ err: suiErr, network }, 'Sui settlement error');
        settleTotal.inc({ network, result: 'failed' });
        recordDuration(startTime, network);
        return res.json({ success: false, payer: 'unknown', transaction: '', network, errorReason: 'transaction_failed' });
      }
    }

    // Resolve EVM network from CAIP-2 identifier
    const networkConfig = resolveEvmNetwork(network);
    if (!networkConfig) {
      log.warn({ network }, 'Unknown payment network');
      settleTotal.inc({ network, result: 'failed' });
      return res.json({
        success: false,
        payer: paymentPayload.payload?.authorization?.from || 'unknown',
        transaction: '',
        network: network || 'unknown',
        errorReason: 'invalid_network'
      });
    }

    // x402 Exact EVM, EIP-3009 (`transferWithAuthorization` on the token). The
    // spec default: an absent assetTransferMethod selects it. Every check runs
    // here; /settle never relies on a prior /verify.
    if (selectsEip3009(paymentRequirements)) {
      const refuse = (r: { reason: string; payer: string; metric: string }) => {
        settleTotal.inc({ network, result: r.metric === 'invalid' ? 'failed' : r.metric });
        recordDuration(startTime, network);
        return res.json({ success: false, payer: r.payer, transaction: '', network, errorReason: r.reason });
      };
      // The time window is checked below, after the pending-settlement lookup.
      const offline = await checkEip3009Offline(paymentPayload, paymentRequirements, networkConfig, EIP3009_SETTLE_MARGIN_SECONDS, { checkTimeWindow: false });
      if (!offline.ok) return refuse(offline);
      const { auth, signature, token } = offline;
      const windowRefusal = () => {
        const window = checkEip3009TimeWindow(auth, BigInt(Math.floor(Date.now() / 1000)), EIP3009_SETTLE_MARGIN_SECONDS);
        return window.ok ? null : { reason: window.reason, payer: auth.from, metric: 'invalid' };
      };
      // Mode is decided before any RPC, as on the Permit2 path: disabled and
      // simulated settlement never touch the chain.
      const mode = resolveSettlementMode();
      if (mode === 'disabled') {
        settleTotal.inc({ network, result: 'settlement_disabled' }); recordDuration(startTime, network);
        return res.json({ success: false, payer: auth.from, transaction: '', network, errorReason: 'settlement_disabled' });
      }
      if (mode === 'simulated') {
        const late = windowRefusal();
        if (late) return refuse(late);
        const previous = nonceTracker.getSettled(network, auth.from, auth.nonce);
        res.set('X-Settlement-Mode', 'simulated');
        if (previous?.simulated) return res.json({ success: true, payer: previous.payer, transaction: previous.txHash, network: previous.network });
        const txHash = `SIMULATED${Math.random().toString(36).slice(2)}${Date.now()}`;
        nonceTracker.markSettled(network, auth.from, auth.nonce, { txHash, payer: auth.from, network, simulated: true });
        return res.json({ success: true, payer: auth.from, transaction: txHash, network });
      }
      if (!networkConfig.privateKey && !config.evmKms) throw new Error(`Facilitator private key not configured for ${networkConfig.label}`);
      const chain = { id: networkConfig.chainId, name: networkConfig.label, nativeCurrency: { decimals: 18, name: 'Native', symbol: 'NATIVE' }, rpcUrls: { default: { http: [networkConfig.rpcUrl] } } };
      const account = await facilitatorEvmAccount(networkConfig.privateKey);
      const wallet = createWalletClient({ account, chain, transport: http(networkConfig.rpcUrl) });
      const isRadius = networkConfig.chainId === config.radiusChainId || networkConfig.chainId === config.radiusTestnetChainId;
      const tokenAddress = token.address as `0x${string}`;
      const args = transferWithAuthorizationArgs(auth, signature) as any;
      const calldata = encodeFunctionData({ abi: eip3009Abi, functionName: 'transferWithAuthorization', args });
      const pendingKey = pendingSettlementKey(networkConfig.chainId, tokenAddress, calldata);
      const store = pendingSettlements();
      // A payment this process broadcast has already used its nonce and moved the
      // payer's balance, so the usual pre-queue refusals would answer its retry
      // "failed". A record skips them; whether this is a hit is decided by the
      // read inside the queue, never by this one.
      const peeked = await store.get(pendingKey);
      let client;
      if (peeked) client = eip3009Client(networkConfig);
      else {
        const late = windowRefusal();
        if (late) return refuse(late);
        const checked = await checkEip3009Chain(offline, networkConfig, log);
        if (!checked.ok) return refuse(checked);
        client = checked.client;
      }
      type Outcome = { kind: 'refused'; refusal: { reason: string; payer: string; metric: string } } | { kind: 'used' } | { kind: 'settled'; hash: `0x${string}`; transferSeen: boolean; reconciled: boolean };
      const outcome = await settlementQueue.enqueue(account.address, async (): Promise<Outcome> => {
        // Retry of a payment we broadcast: reconcile against OUR transaction, never broadcast.
        const record = await store.get(pendingKey);
        if (record) {
          await store.delete(pendingKey);
          const r = await reconcilePending(client, record.hash, { to: tokenAddress, from: account.address, input: calldata }, log);
          if (r.kind === 'mined') return { kind: 'settled', hash: record.hash, transferSeen: receiptHasTransfer(r.receipt.logs, tokenAddress, auth), reconciled: true };
          if (r.kind === 'reverted') throw revertedError(record.hash);
          if (r.kind === 'pending') { await store.set(pendingKey, record); throw pendingError(record.hash); }
          // 'mismatch': the stored transaction is not this request's broadcast → a miss.
        }
        if (peeked) {
          // The record was gone by the time this request reached the queue, so
          // the checks skipped above run now.
          const late = windowRefusal();
          if (late) return { kind: 'refused', refusal: late };
          const checked = await checkEip3009Chain(offline, networkConfig, log);
          if (!checked.ok) return { kind: 'refused', refusal: checked };
        }
        // Inside the queue: a concurrent duplicate waits here until the first one
        // is mined, then finds the nonce used instead of broadcasting a revert.
        const used = await client.readContract({ address: tokenAddress, abi: eip3009Abi, functionName: 'authorizationState', args: [auth.from as `0x${string}`, auth.nonce as `0x${string}`] });
        if (used) return { kind: 'used' };
        if (!isRadius) await client.simulateContract({ account: account.address, address: tokenAddress, abi: eip3009Abi, functionName: 'transferWithAuthorization', args });
        const gasOverrides: { gasPrice?: bigint } = {};
        if (isRadius) gasOverrides.gasPrice = (await client.getGasPrice()) + 1000000000n;
        const hash = await wallet.writeContract({ address: tokenAddress, abi: eip3009Abi, functionName: 'transferWithAuthorization', args, ...gasOverrides });
        let receipt;
        try { receipt = await client.waitForTransactionReceipt({ hash, confirmations: 1 }); }
        catch (error: any) { return recordPendingAndThrow(pendingKey, hash, error, PENDING_SETTLEMENT_TTL_MS, log); }
        if (receipt.status === 'reverted') throw revertedError(hash);
        return { kind: 'settled', hash, transferSeen: receiptHasTransfer(receipt.logs, tokenAddress, auth), reconciled: false };
      });
      if (outcome.kind === 'refused') return refuse(outcome.refusal);
      if (outcome.kind === 'used') {
        settleTotal.inc({ network, result: 'failed' }); recordDuration(startTime, network);
        return res.json({ success: false, payer: auth.from, transaction: '', network, errorReason: EIP3009_NONCE_ALREADY_USED });
      }
      if (!outcome.transferSeen) {
        // Mined and succeeded, but the token did not log the transfer we signed
        // for. Not a success we can vouch for; the hash goes back for reconciling.
        log.error({ network, payer: auth.from, txHash: outcome.hash, errorReason: 'settlement_effects_mismatch' }, 'EIP-3009 receipt lacks the expected Transfer event');
        settleTotal.inc({ network, result: 'settlement_effects_mismatch' }); recordDuration(startTime, network);
        return res.json({ success: false, payer: auth.from, transaction: outcome.hash, network, errorReason: 'settlement_effects_mismatch' });
      }
      if (outcome.reconciled) log.info({ network, payer: auth.from, txHash: outcome.hash }, 'EIP-3009 retry reconciled against our pending transaction');
      settleTotal.inc({ network, result: outcome.reconciled ? 'replay' : 'success' }); recordDuration(startTime, network);
      return res.json({ success: true, payer: auth.from, transaction: outcome.hash, network });
    }

    // Standard x402 Exact EVM settlement, Permit2 method (EIP-3009 is handled above).
    // The canonical proxy enforces witness.to, so the facilitator cannot alter
    // the recipient or amount after the payer has signed.
    {
    if (paymentPayload.accepted?.network !== paymentRequirements.network || paymentPayload.accepted?.amount !== paymentRequirements.amount || !sameEvmAddress(paymentPayload.accepted?.asset, paymentRequirements.asset) || !sameEvmAddress(paymentPayload.accepted?.payTo, paymentRequirements.payTo) || paymentPayload.accepted?.extra?.assetTransferMethod !== 'permit2' || paymentPayload.accepted?.extra?.name !== paymentRequirements.extra?.name || paymentPayload.accepted?.extra?.version !== paymentRequirements.extra?.version) {
      settleTotal.inc({ network, result: 'failed' });
      return res.json({ success: false, payer: 'unknown', transaction: '', network, errorReason: 'invalid_payload' });
    }
    // The time window is checked inside the queue, after the pending-settlement lookup.
    const parsedPermit2 = parsePermit2(paymentPayload.payload, paymentRequirements, paymentPayload.extensions, { checkTimeWindow: false });
    if (!parsedPermit2.ok) {
      settleTotal.inc({ network, result: 'failed' });
      return res.json({ success: false, payer: parsedPermit2.payer, transaction: '', network, errorReason: parsedPermit2.reason });
    }
    const tokenConfigForPermit2 = resolveToken(networkConfig.chainId, parsedPermit2.auth.permitted.token);
    if (!tokenConfigForPermit2) { settleTotal.inc({ network, result: 'failed' }); return res.json({ success: false, payer: parsedPermit2.auth.from, transaction: '', network, errorReason: 'unsupported_asset' }); }
    if (parsedPermit2.auth.from.toLowerCase() === parsedPermit2.auth.witness.to.toLowerCase()) { settleTotal.inc({ network, result: 'failed' }); return res.json({ success: false, payer: parsedPermit2.auth.from, transaction: '', network, errorReason: 'invalid_self_payment' }); }
    // Refuse before signature or RPC work when this instance is not permitted
    // to settle. A disabled facilitator must never look like it made a payment.
    const permit2Mode = resolveSettlementMode();
    if (permit2Mode === 'disabled') { settleTotal.inc({ network, result: 'settlement_disabled' }); recordDuration(startTime, network); return res.json({ success: false, payer: parsedPermit2.auth.from, transaction: '', network, errorReason: 'settlement_disabled' }); }
    let permit2SignatureOk = false;
    try { permit2SignatureOk = await verifyPermit2Signature(parsedPermit2.auth, parsedPermit2.signature, networkConfig.chainId); } catch { permit2SignatureOk = false; }
    if (!permit2SignatureOk) { settleTotal.inc({ network, result: 'invalid_signature' }); return res.json({ success: false, payer: parsedPermit2.auth.from, transaction: '', network, errorReason: 'invalid_exact_evm_payload_signature' }); }
    if (parsedPermit2.sponsor) {
      let sponsorSignatureOk = false;
      try { sponsorSignatureOk = await verifySponsorSignature(parsedPermit2.sponsor, tokenConfigForPermit2.name, tokenConfigForPermit2.version, networkConfig.chainId); } catch { sponsorSignatureOk = false; }
      if (!sponsorSignatureOk) { settleTotal.inc({ network, result: 'invalid_signature' }); return res.json({ success: false, payer: parsedPermit2.auth.from, transaction: '', network, errorReason: 'invalid_exact_evm_payload_signature' }); }
    }
    if (permit2Mode === 'simulated') {
      const window = checkPermit2TimeWindow(parsedPermit2.auth, BigInt(Math.floor(Date.now() / 1000)));
      if (!window.ok) { settleTotal.inc({ network, result: 'failed' }); return res.json({ success: false, payer: parsedPermit2.auth.from, transaction: '', network, errorReason: window.reason }); }
      const previous = nonceTracker.getSettled(network, parsedPermit2.auth.from, parsedPermit2.auth.nonce);
      if (previous?.simulated) {
        res.set('X-Settlement-Mode', 'simulated');
        return res.json({ success: true, payer: previous.payer, transaction: previous.txHash, network: previous.network });
      }
      const txHash = `SIMULATED${Math.random().toString(36).slice(2)}${Date.now()}`;
      nonceTracker.markSettled(network, parsedPermit2.auth.from, parsedPermit2.auth.nonce, {
        txHash, payer: parsedPermit2.auth.from, network, simulated: true,
      });
      res.set('X-Settlement-Mode', 'simulated');
      return res.json({ success: true, payer: parsedPermit2.auth.from, transaction: txHash, network });
    }
    if (!networkConfig.privateKey && !config.evmKms) throw new Error(`Facilitator private key not configured for ${networkConfig.label}`);
    const chain = { id: networkConfig.chainId, name: networkConfig.label, nativeCurrency: { decimals: 18, name: 'Native', symbol: 'NATIVE' }, rpcUrls: { default: { http: [networkConfig.rpcUrl] } } };
    const account = await facilitatorEvmAccount(networkConfig.privateKey);
    const wallet = createWalletClient({ account, chain, transport: http(networkConfig.rpcUrl) });
    const publicClient = createPublicClient({ chain, transport: http(networkConfig.rpcUrl) });
    const isRadius = networkConfig.chainId === config.radiusChainId || networkConfig.chainId === config.radiusTestnetChainId;
    const tokenCode = await publicClient.getCode({ address: parsedPermit2.auth.permitted.token as `0x${string}` });
    if (!tokenCode || tokenCode === '0x') {
      log.error({ payer: parsedPermit2.auth.from, network, token: parsedPermit2.auth.permitted.token, result: 'settlement_asset_unavailable' }, 'Settlement refused: configured token has no deployed bytecode on the target chain');
      settleTotal.inc({ network, result: 'settlement_asset_unavailable' });
      recordDuration(startTime, network);
      return res.json({ success: false, payer: parsedPermit2.auth.from, transaction: '', network, errorReason: 'unsupported_asset' });
    }
    const proxyCode = await publicClient.getCode({ address: X402_PERMIT2_PROXY });
    if (!proxyCode || proxyCode === '0x') {
      log.error({ payer: parsedPermit2.auth.from, network, proxy: X402_PERMIT2_PROXY, errorReason: 'settlement_proxy_unavailable' }, 'Settlement refused: canonical Permit2 proxy has no deployed bytecode');
      settleTotal.inc({ network, result: 'settlement_proxy_unavailable' });
      recordDuration(startTime, network);
      return res.json({ success: false, payer: parsedPermit2.auth.from, transaction: '', network, errorReason: 'settlement_proxy_unavailable' });
    }
    const permit = { permitted: { token: parsedPermit2.auth.permitted.token as `0x${string}`, amount: BigInt(parsedPermit2.auth.permitted.amount) }, nonce: BigInt(parsedPermit2.auth.nonce), deadline: BigInt(parsedPermit2.auth.deadline) };
    const witness = { to: parsedPermit2.auth.witness.to as `0x${string}`, validAfter: BigInt(parsedPermit2.auth.witness.validAfter) };
    const args: any = parsedPermit2.sponsor ? [{ value: BigInt(parsedPermit2.sponsor.amount), deadline: BigInt(parsedPermit2.sponsor.deadline), r: `0x${parsedPermit2.sponsor.signature.slice(2, 66)}`, s: `0x${parsedPermit2.sponsor.signature.slice(66, 130)}`, v: parseInt(parsedPermit2.sponsor.signature.slice(130), 16) }, permit, parsedPermit2.auth.from as `0x${string}`, witness, parsedPermit2.signature as `0x${string}`] : [permit, parsedPermit2.auth.from as `0x${string}`, witness, parsedPermit2.signature as `0x${string}`];
    const functionName: any = parsedPermit2.sponsor ? 'settleWithPermit' : 'settle';
    const calldata = encodeFunctionData({ abi: proxyAbi, functionName, args });
    const pendingKey = pendingSettlementKey(networkConfig.chainId, X402_PERMIT2_PROXY, calldata);
    const store = pendingSettlements();
    const permitNonce = BigInt(parsedPermit2.auth.nonce);
    type Outcome = { kind: 'refused'; reason: string } | { kind: 'used' } | { kind: 'settled'; hash: `0x${string}`; reconciled: boolean };
    // Order inside the queue is part of the fix (spec §4): pending-record read →
    // on a miss only: time window → Permit2 nonce bitmap → simulate → broadcast.
    // Reading the bitmap first would fail every reconcilable retry, because our
    // mined pending transaction has already set the bit.
    const outcome = await settlementQueue.enqueue(account.address, async (): Promise<Outcome> => {
      const record = await store.get(pendingKey);
      if (record) {
        await store.delete(pendingKey);
        const r = await reconcilePending(publicClient as any, record.hash, { to: X402_PERMIT2_PROXY, from: account.address, input: calldata }, log);
        if (r.kind === 'mined') return { kind: 'settled', hash: record.hash, reconciled: true };
        if (r.kind === 'reverted') throw revertedError(record.hash);
        if (r.kind === 'pending') { await store.set(pendingKey, record); throw pendingError(record.hash); }
        // 'mismatch': the stored transaction is not this request's broadcast → a miss.
      }
      const window = checkPermit2TimeWindow(parsedPermit2.auth, BigInt(Math.floor(Date.now() / 1000)));
      if (!window.ok) return { kind: 'refused', reason: window.reason };
      // A direct read, never a match on viem's error text (it embeds call
      // arguments). Also stops Radius, which skips simulation, from broadcasting
      // a transaction that can only revert.
      const bitmap = await publicClient.readContract({ address: PERMIT2_ADDRESS, abi: permit2NonceBitmapAbi, functionName: 'nonceBitmap', args: [parsedPermit2.auth.from as `0x${string}`, permit2NonceWord(permitNonce)] });
      if (permit2NonceUsed(bitmap, permitNonce)) return { kind: 'used' };
      // Keep preflight and broadcast in one serialization boundary: otherwise
      // concurrent duplicates can all preflight before Permit2 consumes its nonce.
      if (!isRadius) await publicClient.simulateContract({ account: account.address, address: X402_PERMIT2_PROXY, abi: proxyAbi, functionName, args });
      const gasOverrides: { gasPrice?: bigint } = {};
      if (isRadius) gasOverrides.gasPrice = (await publicClient.getGasPrice()) + 1000000000n;
      const hash = await wallet.writeContract({ address: X402_PERMIT2_PROXY, abi: proxyAbi, functionName, args, ...gasOverrides });
      let receipt;
      try { receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1 }); }
      catch (error: any) { return recordPendingAndThrow(pendingKey, hash, error, PENDING_SETTLEMENT_TTL_MS, log); }
      if (receipt.status === 'reverted') throw revertedError(hash);
      return { kind: 'settled', hash, reconciled: false };
    });
    if (outcome.kind === 'refused') { settleTotal.inc({ network, result: 'failed' }); recordDuration(startTime, network); return res.json({ success: false, payer: parsedPermit2.auth.from, transaction: '', network, errorReason: outcome.reason }); }
    if (outcome.kind === 'used') {
      // No record of a broadcast of ours (restart, other machine, TTL, or after a
      // confirmed success): a used nonce is never answered as success (spec §6).
      settleTotal.inc({ network, result: 'failed' }); recordDuration(startTime, network);
      return res.json({ success: false, payer: parsedPermit2.auth.from, transaction: '', network, errorReason: 'permit2_invalid_nonce' });
    }
    if (outcome.reconciled) log.info({ network, payer: parsedPermit2.auth.from, txHash: outcome.hash }, 'Permit2 retry reconciled against our pending transaction');
    settleTotal.inc({ network, result: outcome.reconciled ? 'replay' : 'success' }); recordDuration(startTime, network);
    return res.json({ success: true, payer: parsedPermit2.auth.from, transaction: outcome.hash, network });
    }

    log.debug({ network, label: networkConfig.label }, 'EVM settlement');

    // Extract v2 authorization + signature
    const { authorization, signature } = paymentPayload.payload || {};

    if (!authorization) {
      log.warn({ network }, 'Missing authorization data');
      settleTotal.inc({ network, result: 'failed' });
      return res.json({
        success: false,
        payer: 'unknown',
        transaction: '',
        network,
        errorReason: 'invalid_payload'
      });
    }

    const owner = authorization.from;
    const spender = authorization.to;
    const value = authorization.value;
    const deadline = authorization.validBefore;
    const nonce = authorization.nonce;
    const recipient = paymentRequirements.payTo;

    // Resolve token from asset address in paymentRequirements
    const assetAddress = paymentRequirements.asset;
    const tokenConfig = assetAddress ? resolveToken(networkConfig.chainId, assetAddress) : null;
    const tokenAddress = tokenConfig?.address || networkConfig.sbcTokenAddress;

    if (assetAddress && !tokenConfig) {
      log.warn({ asset: assetAddress, network }, 'Unsupported asset for network');
      settleTotal.inc({ network, result: 'failed' });
      return res.json({
        success: false,
        payer: owner,
        transaction: '',
        network,
        errorReason: 'unsupported_asset'
      });
    }

    // Nonce replay protection — if already settled, return the original success response (idempotent)
    const previousSettlement: any = nonceTracker.getSettled(network, owner, nonce);
    if (previousSettlement) {
      log.info({ payer: owner, network, nonce, txHash: previousSettlement.txHash }, 'Idempotent replay — returning original settlement');
      settleTotal.inc({ network, result: 'replay' });
      if (previousSettlement.simulated) res.set('X-Settlement-Mode', 'simulated');
      return res.json({
        success: true,
        payer: previousSettlement.payer,
        transaction: previousSettlement.txHash,
        network: previousSettlement.network,
      });
    }

    // Reject a malformed signature before spending an RPC round trip on it.
    // A 65-byte compact signature is "0x" + 130 hex chars. Anything shorter makes
    // slice() return "" and parseInt() return NaN, which viem then throws on while
    // ABI-encoding — surfacing as a generic gas_estimation_failed rather than the
    // client error it actually is.
    if (!isWellFormedSignature(signature)) {
      log.warn({ payer: owner, network, errorReason: 'permit_signature_invalid' }, 'Malformed permit signature');
      settleTotal.inc({ network, result: 'invalid_signature' });
      recordDuration(startTime, network);
      return res.json({
        success: false,
        payer: owner,
        transaction: '',
        network,
        errorReason: 'permit_signature_invalid',
      });
    }

    // Derive v, r, s from compact signature for on-chain permit()
    const r = `0x${signature.slice(2, 66)}` as `0x${string}`;
    const s = `0x${signature.slice(66, 130)}` as `0x${string}`;
    const v = parseInt(signature.slice(130, 132), 16);

    log.debug({ payer: owner, spender, recipient, value, deadline: new Date(Number(deadline) * 1000).toISOString() }, 'Authorization details');

    // Pre-settle deadline check — don't waste gas on an expired permit
    const SAFETY_MARGIN_SECONDS = 30;
    const now = Math.floor(Date.now() / 1000);
    const deadlineNum = Number(deadline);
    if (now > deadlineNum) {
      log.warn({ payer: owner, network, errorReason: 'permit_expired', expiredAt: deadlineNum }, 'Permit already expired');
      settleTotal.inc({ network, result: 'expired' });
      return res.json({
        success: false,
        payer: owner,
        transaction: '',
        network,
        errorReason: 'permit_expired',
        expiredAt: deadlineNum,
        suggestRetry: true,
      });
    }
    if (deadlineNum - now < SAFETY_MARGIN_SECONDS) {
      log.warn({ payer: owner, network, errorReason: 'permit_expired', remainingSeconds: deadlineNum - now, safetyMargin: SAFETY_MARGIN_SECONDS }, 'Permit expires within safety margin');
      settleTotal.inc({ network, result: 'expired' });
      return res.json({
        success: false,
        payer: owner,
        transaction: '',
        network,
        errorReason: 'permit_expired',
        expiredAt: deadlineNum,
        remainingSeconds: deadlineNum - now,
        suggestRetry: true,
      });
    }
    log.debug({ remainingSeconds: deadlineNum - now }, 'Permit deadline OK');

    if (!networkConfig.privateKey && !config.evmKms) {
      throw new Error(`Facilitator private key not configured for ${networkConfig.label}. Set the appropriate env var in .env.`);
    }

    // Radius uses RUSD as native gas token with Turnstile auto-conversion from SBC.
    // Radius supports both legacy and EIP-1559 txs, BUT viem's default EIP-1559
    // sets maxPriorityFeePerGas=0 which Radius rejects as "gas price too low."
    // We use legacy (type 0) with explicit gasPrice — simpler and proven on mainnet.
    // eth_estimateGas is broken on Radius regardless of tx type (Turnstile issue).
    // Base: EIP-1559 tx (type 2) — viem default when no gasPrice override.
    const isRadius = networkConfig.chainId === config.radiusChainId || networkConfig.chainId === config.radiusTestnetChainId;

    // Build chain object for viem — Radius uses RUSD as native gas token
    const chain = {
      id: networkConfig.chainId,
      name: networkConfig.label,
      network,
      nativeCurrency: { decimals: 18, name: 'RUSD', symbol: 'RUSD' },
      rpcUrls: { default: { http: [networkConfig.rpcUrl] } },
      testnet: networkConfig.testnet,
    };

    // Create facilitator account
    const account = await facilitatorEvmAccount(networkConfig.privateKey);

    // --- Authorization constraints (x402 spec steps 3-5) ---------------------
    // /settle cannot lean on /verify. The spec defines flows (upfront, escrow)
    // where /verify never runs, and even in the default flow the two are separate
    // unauthenticated requests with nothing linking them — the same reasoning the
    // Solana branch above acts on by calling verifySolanaPayment() inline.
    // Until 2026-09-17 this branch re-checked only the signature and the deadline,
    // so a permit authorizing 1 base unit settled successfully against any
    // requirement and returned success:true. The settle response carries no amount,
    // so a resource server could not detect the underpayment without reading the
    // chain. Reported externally; see security-triage#16.
    // These mirror verify.ts steps 3-5 and MUST stay in sync with it.

    // Step 3 — the authorized value must cover what the requirement asks for.
    if (BigInt(value) < BigInt(paymentRequirements.amount)) {
      log.warn(
        { payer: owner, network, value, required: paymentRequirements.amount, errorReason: 'invalid_exact_evm_payload_authorization_value_mismatch' },
        'Insufficient amount'
      );
      settleTotal.inc({ network, result: 'failed' });
      recordDuration(startTime, network);
      return res.json({
        success: false,
        payer: owner,
        transaction: '',
        network,
        errorReason: 'invalid_exact_evm_payload_authorization_value_mismatch',
      });
    }

    // Step 4 — reject a permit whose activation time has not arrived. The deadline
    // (validBefore) is checked above; validAfter was not checked at all.
    const validAfterNum = Number(authorization.validAfter || '0');
    if (now < validAfterNum) {
      log.warn(
        { payer: owner, network, validAfter: validAfterNum, errorReason: 'invalid_exact_evm_payload_authorization_valid_after' },
        'Permit not yet valid'
      );
      settleTotal.inc({ network, result: 'failed' });
      recordDuration(startTime, network);
      return res.json({
        success: false,
        payer: owner,
        transaction: '',
        network,
        errorReason: 'invalid_exact_evm_payload_authorization_valid_after',
      });
    }

    // Step 5 — the permit must name THIS facilitator as spender. Resolved through
    // verify.ts's own helper so both endpoints agree; deliberately NOT compared
    // against the signing key's address, because if a deployment's configured
    // address ever drifted from its key, settle would reject payloads verify had
    // just accepted. Without this check the facilitator pays gas to grant an
    // attacker-chosen spender an allowance, and transferFrom then reverts.
    const facilitatorAddress: any = resolveEvmFacilitatorAddress(network);
    if (facilitatorAddress && spender.toLowerCase() !== facilitatorAddress.toLowerCase()) {
      log.warn(
        { payer: owner, network, spender, expected: facilitatorAddress, errorReason: 'invalid_exact_evm_payload_recipient_mismatch' },
        'Spender does not match facilitator'
      );
      settleTotal.inc({ network, result: 'failed' });
      recordDuration(startTime, network);
      return res.json({
        success: false,
        payer: owner,
        transaction: '',
        network,
        errorReason: 'invalid_exact_evm_payload_recipient_mismatch',
      });
    }

    log.debug({ payer: owner, network }, 'Authorization constraints OK (value, validAfter, spender)');

    // Create wallet client
    const walletClient = createWalletClient({
      account,
      chain,
      transport: http(networkConfig.rpcUrl),
    });

    // Create public client — use fast polling to minimize receipt wait overhead
    const publicClient = createPublicClient({
      chain,
      transport: http(networkConfig.rpcUrl),
      pollingInterval: 100,
    });

    log.debug({ label: networkConfig.label }, 'Executing transfer');

    // Settlement mode. Real settlement is enabled with ENABLE_REAL_SETTLEMENT=true.
    // Simulation (no on-chain call, fabricated hash) is a local-development aid and
    // must be opted into with ALLOW_SIMULATED_SETTLEMENT=true. With neither set the
    // route refuses, instead of reporting a settlement that never happened. It used
    // to fall through to simulation by default, so a fresh deploy answered every
    // settle with success:true and a random hash (issue #2).
    const evmMode = resolveSettlementMode();
    const useRealSettlement = evmMode === 'real';

    if (evmMode === 'disabled') {
      log.error({ payer: owner, network, errorReason: 'settlement_disabled' }, 'Settlement refused: ENABLE_REAL_SETTLEMENT is not "true" and ALLOW_SIMULATED_SETTLEMENT is not set');
      settleTotal.inc({ network, result: 'settlement_disabled' });
      recordDuration(startTime, network);
      return res.json({
        success: false,
        payer: owner,
        transaction: '',
        network,
        errorReason: 'settlement_disabled',
      });
    }

    let txHash: string;
    let simulated = false;

    if (useRealSettlement) {
      log.info({ payer: owner, network, mode: 'real', queueDepth: settlementQueue.pending(account.address) }, 'Real settlement: ERC-2612 Permit + TransferFrom');

      // ERC-2612 Permit ABI
      const ERC20_PERMIT_ABI = [
        {
          inputs: [
            { name: 'owner', type: 'address' },
            { name: 'spender', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
            { name: 'v', type: 'uint8' },
            { name: 'r', type: 'bytes32' },
            { name: 's', type: 'bytes32' }
          ],
          name: 'permit',
          outputs: [],
          stateMutability: 'nonpayable',
          type: 'function'
        },
        {
          inputs: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'amount', type: 'uint256' }
          ],
          name: 'transferFrom',
          outputs: [{ name: '', type: 'bool' }],
          stateMutability: 'nonpayable',
          type: 'function'
        }
      ] as const;

      log.debug({ token: tokenAddress }, 'Token contract');

      // Gas estimation dry-run — catch reverts before wasting gas.
      // Skip for Radius: eth_estimateGas always returns "Exec Failed" on Radius
      if (!isRadius) {
        log.debug('Estimating gas for permit()');
        try {
          await publicClient.estimateContractGas({
            address: tokenAddress as `0x${string}`,
            abi: ERC20_PERMIT_ABI,
            functionName: 'permit',
            args: [
              owner as `0x${string}`,
              spender as `0x${string}`,
              BigInt(value),
              BigInt(deadline),
              v,
              r as `0x${string}`,
              s as `0x${string}`
            ],
            account: account.address,
          });
          log.debug('Gas estimation passed');
        } catch (gasError: any) {
          // Estimation simulates permit(); a revert here is normally the client's
          // permit being invalid, so classify it instead of dumping everything
          // into the catch-all `failed` label the settle alert watches.
          const gasErr = categorizeSettleError(gasError);
          const classified = gasErr.errorCategory !== 'unknown';
          log.warn({ err: gasError, payer: owner, network, errorCategory: gasErr.errorCategory }, 'Gas estimation failed');
          settleTotal.inc({ network, result: classified ? gasErr.errorCategory : 'failed' });
          recordDuration(startTime, network);
          return res.json({
            success: false,
            payer: owner,
            transaction: '',
            network,
            // Same reason as the categorizer: no raw text to the caller. The
            // full gasError is on the log.warn above.
            errorReason: classified ? gasErr.errorReason : 'gas_estimation_failed',
          });
        }
      } else {
        log.debug('Skipping gas estimation (Radius fee abstraction incompatible)');
      }

      // Serialize on-chain execution per facilitator wallet to prevent nonce collisions.
      // Critical for chains without a mempool (Radius) where concurrent nonce submissions fail.
      const onChainResult = await settlementQueue.enqueue(account.address, async () => {
        // Fetch nonce INSIDE the queue — guarantees sequential nonce assignment
        const pendingNonce = await publicClient.getTransactionCount({
          address: account.address,
          blockTag: 'pending',
        });

        // Passing gasPrice forces viem to send type 0 (legacy) tx for Radius.
        const gasOverrides: { gasPrice?: bigint } = {};
        if (isRadius) {
          gasOverrides.gasPrice = (await publicClient.getGasPrice()) + 1000000000n;
          log.debug({ gasPrice: gasOverrides.gasPrice.toString() }, 'Radius legacy gasPrice');
        }

        // Step 1: Call permit() to approve the facilitator
        log.debug({ step: 1, payer: owner, spender, value, deadline, nonce: pendingNonce }, 'Calling permit()');

        const permitHash = await walletClient.writeContract({
          address: tokenAddress as `0x${string}`,
          abi: ERC20_PERMIT_ABI,
          functionName: 'permit',
          args: [
            owner as `0x${string}`,
            spender as `0x${string}`,
            BigInt(value),
            BigInt(deadline),
            v,
            r as `0x${string}`,
            s as `0x${string}`
          ],
          nonce: pendingNonce,
          ...gasOverrides,
        });

        log.debug({ permitHash }, 'Waiting for permit confirmation');
        const permitReceipt = await publicClient.waitForTransactionReceipt({
          hash: permitHash,
          confirmations: 1
        });
        // A receipt is not a success. viem resolves for a reverted transaction too,
        // so without this check a reverted permit reads as confirmed. Matching
        // 'reverted' explicitly rather than "not success" so an RPC that omits the
        // field cannot fail an otherwise good settlement.
        if (permitReceipt.status === 'reverted') {
          const err: any = new Error('permit transaction reverted on chain');
          err.permitHash = permitHash;
          err.transactionReverted = true;
          throw err;
        }
        log.debug({ permitHash }, 'Permit confirmed');

        // Step 2: Call transferFrom() to move tokens to merchant
        // Retry up to 3 times — RPC nodes may not have the permit tx yet
        log.debug({ step: 2, from: owner, to: recipient, amount: value }, 'Calling transferFrom()');

        let transferHash = '' as `0x${string}`;
        const maxRetries = 3;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          try {
            transferHash = await walletClient.writeContract({
              address: tokenAddress as `0x${string}`,
              abi: ERC20_PERMIT_ABI,
              functionName: 'transferFrom',
              args: [
                owner as `0x${string}`,      // Payer
                recipient as `0x${string}`,  // Merchant
                BigInt(value)
              ],
              nonce: pendingNonce + 1,
              ...gasOverrides,
            });
            break;
          } catch (err: any) {
            const msg = err?.message || '';
            if (attempt < maxRetries && msg.includes('insufficient allowance')) {
              log.warn({ attempt, maxRetries }, 'transferFrom failed (allowance not propagated), retrying');
              await new Promise(r => setTimeout(r, 1000));
              continue;
            }
            // Attach the permit hash so the caller can debug on-chain
            err.permitHash = permitHash;
            throw err;
          }
        }

        log.debug({ txHash: transferHash }, 'Waiting for transfer confirmation');

        // transferFrom is broadcast: the tokens may already have moved. Past this
        // point no failure is terminal, and every answer must carry the hash so the
        // caller can reconcile on chain instead of re-signing a fresh permit.
        let receipt;
        try {
          receipt = await publicClient.waitForTransactionReceipt({
            hash: transferHash,
            confirmations: 1
          });
        } catch (err: any) {
          err.broadcastHash = transferHash;
          err.permitHash = permitHash;
          err.settlementPending = true;
          throw err;
        }

        if (receipt.status === 'reverted') {
          const err: any = new Error('transferFrom transaction reverted on chain');
          err.broadcastHash = transferHash;
          err.permitHash = permitHash;
          err.transactionReverted = true;
          throw err;
        }

        return { txHash: transferHash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed };
      });

      txHash = onChainResult.txHash;

      log.info({
        action: 'settle', network, payer: owner, txHash, blockNumber: onChainResult.blockNumber.toString(), gasUsed: onChainResult.gasUsed.toString(), success: true,
      }, 'Settlement complete');
    } else {
      simulated = true;
      log.warn({ payer: owner, network, mode: 'simulated' }, 'Simulated settlement: no on-chain transaction (ALLOW_SIMULATED_SETTLEMENT is set)');

      // Fabricated transaction hash. Nothing was sent to any chain.
      txHash = `0x${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`;

      log.info({ action: 'settle', network, payer: owner, txHash, success: true, mode: 'simulated' }, 'Simulated settlement complete');
    }

    // Mark nonce as settled with tx hash for idempotent replay
    nonceTracker.markSettled(network, owner, nonce, { txHash, payer: owner, network, ...(simulated ? { simulated: true } : {}) });
    settleTotal.inc({ network, result: 'success' });
    recordDuration(startTime, network);

    // Simulated settlements are marked out of band, so the fabricated hash can
    // never pass for a real one to anyone reading the response. The body keeps
    // exactly the SettleResponse fields the spec defines.
    if (simulated) res.set('X-Settlement-Mode', 'simulated');

    res.json({
      success: true,
      payer: owner,
      transaction: txHash,
      network,
    });

  } catch (error: any) {
    // Try to extract payer and network from request if possible
    let payer = 'unknown';
    try {
      payer = req.body.paymentPayload?.payload?.permit2Authorization?.from || req.body.paymentPayload?.payload?.authorization?.from || 'unknown';
      const rawNetwork = req.body.paymentPayload?.accepted?.network;
      if (rawNetwork) network = toCaip2Network(rawNetwork);
    } catch {}

    // The transfer was broadcast but its outcome could not be read. Per x402 v2 this
    // is NOT terminal and MUST carry the broadcast hash, so the caller reconciles on
    // chain instead of reading "failed" and signing a fresh permit — a second payment.
    // Broadcast, unconfirmed, and the pending record could not be written. Still
    // carries the hash, under a code upstream middleware does not retry: a retry
    // with no record would broadcast again.
    if (error?.pendingUnrecorded && error?.broadcastHash) {
      log.error({ err: error, action: 'settle', network, payer, txHash: error.broadcastHash, errorReason: 'settlement_unconfirmed' }, 'Settlement broadcast, unconfirmed, and not recorded');
      settleTotal.inc({ network, result: 'settlement_pending' });
      recordDuration(startTime, network);
      return res.status(200).json({ success: false, payer, transaction: error.broadcastHash, network, errorReason: 'settlement_unconfirmed' });
    }

    if (error?.settlementPending && error?.broadcastHash) {
      log.error({ err: error, action: 'settle', network, payer, txHash: error.broadcastHash, errorReason: 'settlement_pending' }, 'Settlement broadcast but unconfirmed');
      settleTotal.inc({ network, result: 'settlement_pending' });
      recordDuration(startTime, network);
      return res.status(200).json({
        success: false,
        payer,
        transaction: error.broadcastHash,
        network,
        errorReason: 'settlement_pending',
      });
    }

    // Mined and reverted. A definite no, with the hash that proves it.
    if (error?.transactionReverted) {
      const revertedHash = error.broadcastHash || error.permitHash || '';
      log.error({ err: error, action: 'settle', network, payer, txHash: revertedHash, errorReason: 'invalid_transaction_state' }, 'Settlement transaction reverted');
      settleTotal.inc({ network, result: 'tx_reverted' });
      recordDuration(startTime, network);
      return res.status(200).json({
        success: false,
        payer,
        transaction: revertedHash,
        network,
        errorReason: 'invalid_transaction_state',
      });
    }

    // Categorize the error for precise metrics
    const { errorCategory, errorReason } = categorizeSettleError(error);

    // Include partial tx hash if permit succeeded but transferFrom failed
    const partialTxHash = error?.permitHash || '';

    log.error({ err: error, action: 'settle', network, payer, errorCategory, errorReason, permitHash: partialTxHash || undefined }, `Settlement error: ${errorCategory}`);
    settleTotal.inc({ network, result: errorCategory });
    recordDuration(startTime, network);

    res.status(200).json({
      success: false,
      payer,
      transaction: partialTxHash,
      network,
      errorReason,
    });
  }
}

/**
 * A compact ECDSA signature is 65 bytes: r (32) + s (32) + v (1), hex-encoded
 * with an 0x prefix, so exactly 132 characters.
 *
 * Validated up front because the downstream slice/parseInt produces NaN on a
 * short input, and viem throws a RangeError while ABI-encoding it. That lands in
 * the catch-all `failed` metric label instead of `invalid_signature`, which
 * makes a client sending junk look like a facilitator fault.
 */
function isWellFormedSignature(signature: unknown): signature is string {
  return typeof signature === 'string' && /^0x[0-9a-fA-F]{130}$/.test(signature);
}

/**
 * Map a thrown settlement error to a metric label + client-facing reason.
 *
 * Shared by the catch-all handler and the gas-estimation dry run. Estimation
 * simulates permit(), so a revert there is normally the client's permit being
 * bad — a wrong signature, a consumed nonce — not a facilitator fault. It used
 * to return early under the catch-all `failed` label, which put client errors in
 * the bucket the settle alert watches.
 *
 * Order matters: the ECDSA branch must precede the generic revert branch,
 * because viem's message for a bad signature contains both.
 */
export function categorizeSettleError(error: any): { errorCategory: string; errorReason: string } {
  const msg = error?.message || '';
  const shortMsg = error?.shortMessage || '';

  if (msg.includes('insufficient allowance') || shortMsg.includes('insufficient allowance')) {
    return { errorCategory: 'insufficient_allowance', errorReason: 'permit_not_effective' };
  }
  if (msg.includes('nonce too low') || msg.includes('replacement transaction underpriced') || msg.includes('already known')) {
    return { errorCategory: 'nonce_conflict', errorReason: 'tx_nonce_conflict' };
  }
  if (msg.includes('insufficient funds') || msg.includes('gas price too low') || msg.includes('intrinsic gas too low')) {
    return { errorCategory: 'gas_error', errorReason: 'insufficient_gas' };
  }
  if (msg.includes('ECDSA') || msg.includes('invalid signature') || msg.includes('Invalid signer')) {
    return { errorCategory: 'invalid_signature', errorReason: 'permit_signature_invalid' };
  }
  if (msg.includes('execution reverted') || msg.includes('revert')) {
    return { errorCategory: 'tx_reverted', errorReason: `tx_reverted: ${shortMsg || msg.slice(0, 200)}` };
  }
  // Matched lowercased: viem's receipt timeout reads "Timed out while waiting
  // for transaction ...", which `includes('timeout')` misses. Those errors then
  // fell through to `unknown`, so the receipt_timeout metric under-counted and
  // the raw message went to the caller instead of a stable code.
  const lower = msg.toLowerCase();
  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('etimedout') || lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('fetch failed')) {
    return { errorCategory: 'rpc_error', errorReason: 'rpc_connection_error' };
  }
  if (msg.includes('TransactionReceiptNotFoundError') || msg.includes('could not be found')) {
    return { errorCategory: 'receipt_timeout', errorReason: 'tx_receipt_not_found' };
  }
  // Never echo the raw message: viem and node-fetch embed the endpoint URL in
  // their errors, and most providers carry an API key in it. The full error is
  // already on the log line at the call site.
  return { errorCategory: 'unknown', errorReason: 'unexpected_settle_error' };
}

function recordDuration(startTime: bigint, network: string) {
  const durationMs = Number(process.hrtime.bigint() - startTime) / 1e6;
  settleDuration.observe({ network }, durationMs / 1000);
}
