// Sandbox entrypoint for predicted-options-all-week-01 (program/v1, Node 22, standard library only).
// Copies PREDICTED.json from the repository root (/bot) to /output/PREDICTED.json.
// Live trading runs on your own infrastructure using node/bot.mjs;
// this sandbox runs with no network and env_secrets: false.
//
// Garuda Options Compass — authored strategy notes (live logic in node/bot.mjs):
// MPPM at gamma = 10 charges variance steeply and scores liquidation at the
// -100 floor, while paid places need MPPM > 0, so this entry buys only tiny
// long-premium ATM straddles: Deribit BTC_USDC and ETH_USDC options expiring
// 29JAN27 (after the deadline, tightest spreads) plus one HYG call/put pair
// bought in the NYSE session so the window signs on the NYSE trading-day
// grid. Long options cap each leg's loss at the premium paid (at most 0.15%
// of equity per Deribit leg), which removes the liquidation path entirely.
// Entries require a quoted spread of at most 5% of mid, because the venue
// refuses spreads over 10% and surcharges fills over 5%. Exits take profit
// at 1.9x entry, cut at 0.4x, and recenter legs whose strike drifts more
// than 4% from spot; a slow rotation keeps window fills safely above the
// 10-fill gate without paying spread for churn.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Strategy constants mirrored from node/bot.mjs so the sandbox entrypoint
// documents the risk envelope even though it never trades.
const DERIBIT_EXPIRY = '29JAN27';
const US_UNDERLYING = 'HYG';
const MAX_SPREAD_FRAC = 0.05;
const MAX_LEG_PREMIUM_FRAC = 0.0015;
const TAKE_PROFIT_X = 1.9;
const STOP_X = 0.4;
const MPPM_GAMMA = 10;

console.log(
  `garuda-options-compass: gamma=${MPPM_GAMMA} deribitExpiry=${DERIBIT_EXPIRY} us=${US_UNDERLYING} ` +
    `spread<=${MAX_SPREAD_FRAC} legPremium<=${MAX_LEG_PREMIUM_FRAC} tp=${TAKE_PROFIT_X}x stop=${STOP_X}x`,
);

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
