// Local test harness for btc-race bot
// Reads dev window bars and runs bot via runBars protocol

import { createInterface, Readable } from 'node:stream';
import { runBars, type Hello, type Bar, type Batch, type Done, type OrderInput } from './vendor/makefun-bars.ts';
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';

// Build hello from kit metadata
function buildHello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '12345678901234567890', // fixed seed for determinism
    symbols: [{
      symbol: 'CBBTC',
      mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij',
      price_scale: 5,
      qty_scale: 8
    }],
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '1000000000' },
    bar_interval: '1m',
    first_close_ms: 1795878060000,
    caps: {
      max_open_positions: 1,
      max_orders_per_bar: 16,
      max_weight_bps: 10000,
      shorts: false,
      leverage: false
    },
    fees: {
      fee_bps: 4,
      slippage_bps: 2,
      min_notional_quote_units: '100000000'
    },
    latency_bars: 1
  };
}

async function main() {
  // Read bars
  const gunzip = zlib.createGunzip();
  const bars: Bar[] = [];
  const rl = createInterface({ input: fs.createReadStream('./kit/dataset/bars/CBBTC.ndjson.gz').pipe(gunzip), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) bars.push(JSON.parse(line));
  }
  console.error(`Loaded ${bars.length} bars`);

  // Create input stream: hello + batch per bar + done
  const hello: Hello = buildHello();
  const helloLine = JSON.stringify(hello);

  const batches: Batch[] = bars.map((bar, i) => ({
    type: 'batch' as const,
    seq: i,
    t: bar.t,
    bars: [bar],
    fills: [],
    account: {
      cash_quote_units: '1000000000',
      positions: [],
      equity_quote_units: '1000000000'
    }
  }));

  const done: Done = {
    type: 'done',
    seq: bars.length,
    reason: 'end_of_data',
    account: {
      cash_quote_units: '1000000000',
      positions: [],
      equity_quote_units: '1000000000'
    }
  };

  // Build input stream
  const lines = [helloLine, ...batches.map(b => JSON.stringify(b)), JSON.stringify(done)];
  const input = Readable.from(lines.map(l => l + '\n'));

  // Capture output
  const outputs: string[] = [];
  const output = {
    write: (chunk: string) => { outputs.push(chunk.trim()); return true; }
  };

  // Import bot
  const { default: bot } = await import('./main.ts');

  console.error('Running bot...');
  const { state, done: finalDone } = await runBars(bot, { input, output });
  console.error('Bot finished.');

  // Print results
  console.error(`Final cash: ${finalDone.account.cash_quote_units}`);
  console.error(`Final equity: ${finalDone.account.equity_quote_units}`);
  console.error(`Net PnL (micro-USDC): ${BigInt(finalDone.account.equity_quote_units) - 1000000000n}`);
  console.error(`Positions: ${finalDone.account.positions.length}`);
  console.error(`Replies: ${outputs.length}`);

  // Calculate trades and drawdown
  // We'd need to track equity per bar - runBars doesn't expose that directly.
  // For now just show final.
}

main().catch(e => { console.error(e); process.exit(1); });