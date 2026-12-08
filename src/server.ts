import express from 'express';
import cors from 'cors';
import logger from './lib/logger';
import { metricsHandler } from './lib/metrics';
import { requestIdMiddleware } from './middleware/requestId';
import { config, getSuiGrpcUrl, getSuiNetworks, isSuiExactEnabled } from './config';
import { getSuiSettlementLedger } from './sui/settlement-ledger';
import { createRateLimiter } from './protection/rate-limiter';
import { createSizeLimiter, bodyErrorHandler } from './protection/size-limiter';
import { verifyPayment } from './routes/verify';
import { settlePayment, resolveSettlementMode } from './routes/settle';
import { getSupportedNetworks } from './routes/supported';
import { homePage } from './routes/home';
import { healthCheck } from './routes/health';
import { verifyFacilitatorKmsKey } from './evm/kmsSigner';
import { verifySolanaKmsKey } from './solana/kmsSigner';

const app = express();

// Middleware
app.use(cors());
app.use(createSizeLimiter('100kb'));
app.use(requestIdMiddleware);

// Rate limiting: 60 requests per minute per IP on payment endpoints
const paymentRateLimiter = createRateLimiter({ windowMs: 60_000, max: 60 });

// Metrics endpoint (internal)
app.get('/metrics', metricsHandler);

// Home page
app.get('/', homePage);

// Health check
app.get('/health', healthCheck);

// x402 Facilitator endpoints
app.get('/supported', getSupportedNetworks);
app.post('/verify', paymentRateLimiter, verifyPayment);
app.post('/settle', paymentRateLimiter, settlePayment);

// Last: body read/parse errors and anything a route throws → JSON, never a stack trace
app.use(bodyErrorHandler);

// Start server — try config.port, then increment until an available port is found
function startServer(port: number) {

/** Host of an RPC URL, never its path or query: those carry the API key. */
function rpcHost(url: string | undefined): string {
  if (!url) return '(unset)';
  try { return new URL(url).host; } catch { return '(unparseable)'; }
}

  const server = app.listen(port, () => {
    // Which Sui networks this process will answer for, and the host of each
    // node it will ask. A swapped mainnet/testnet endpoint boots clean and
    // silently answers the replay check from the wrong chain, so the loaded
    // pairs have to be readable from the running process. Host only.
    const suiNetworks = isSuiExactEnabled()
      ? getSuiNetworks().map((network) => ({
          network: network.caip2,
          grpcHost: rpcHost(getSuiGrpcUrl(network.caip2)),
        }))
      : [];
    logger.info({
      port,
      // Announce the RPC endpoints this process actually loaded. An operator
      // cannot verify what the running service will not tell them, and a stale
      // process holding an old value looks identical to a fresh one otherwise.
      // Host only — the path and query carry the API key on most providers.
      rpc: {
        solana: rpcHost(config.solanaRpcUrl),
        base: rpcHost(config.baseRpcUrl),
        sui: suiNetworks,
      },
      // Where Sui settlements are recorded. `none` means real Sui settlement
      // refuses with sui_durability_unavailable. Host only: REDIS_URL carries
      // the password.
      suiSettlementLedger: isSuiExactEnabled() ? (getSuiSettlementLedger()?.describe() ?? 'none') : null,
      settlement: resolveSettlementMode(),
      networks: {
        baseMainnet: config.baseFacilitatorAddress || null,
        baseSepolia: config.baseSepoliaFacilitatorAddress || null,
        radiusMainnet: config.radiusFacilitatorAddress || null,
        radiusTestnet: config.radiusTestnetFacilitatorAddress || null,
        solana: config.solanaFacilitatorAddress || null,
      },
    }, 'Facilitator started');
  });
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      logger.warn({ port, nextPort: port + 1 }, 'Port in use, trying next');
      startServer(port + 1);
    } else {
      throw err;
    }
  });
}

verifyFacilitatorKmsKey()
  .then(() => verifySolanaKmsKey())
  .then(() => startServer(config.port))
  .catch((err: unknown) => {
    logger.error({ err: err instanceof Error ? err.message : 'kms check failed' }, 'Facilitator refused to start');
    process.exit(1);
  });
