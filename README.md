# Garuda Options Compass

[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/bimaadijaya007/garuda-options-compass/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/bimaadijaya007/garuda-options-compass/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01)

Entry for the make.fun bounty [Race a live US stocks and crypto options bot on predicted.gg for a week](https://make.fun/bounty/predicted-options-all-week-01): a conservative long-premium options paper-trading bot on predicted.gg, scored by annualized MPPM (gamma = 10) over five NYSE sessions.

## Strategy

MPPM at gamma = 10 penalizes variance steeply, liquidation scores the -100 floor, and paid places need MPPM > 0, so the bot buys small, defined-risk convexity and nothing else:

- **Universe (options only)**: Deribit `BTC_USDC` / `ETH_USDC` options expiring 29JAN27 (after the race deadline, tightest quoted spreads) around the clock, plus one US listed HYG call/put pair (expiry 2027-01-15) bought in the NYSE regular session so the window signs on the NYSE trading-day grid instead of the 365-day UTC grid. The only non-option order is the resting $1 BTC-USD bind order, which never fills.
- **Shape**: long ATM straddles only — never short, never naked. Each leg's worst case is the premium paid, so there is no liquidation path.
- **Sizing**: BTC 0.02 coins and ETH 0.2 coins per leg, each leg capped at 0.15% of equity in premium; HYG one contract per leg.
- **Spread filter**: entries only when the quoted spread is at most 5% of mid (the venue refuses spreads over 10% of mid and surcharges fills over 5%).
- **Exits**: take profit at 1.9x entry premium, cut at 0.4x, recenter a leg whose strike drifts more than 4% from spot (sell, rebuy at-the-money).
- **Fill cadence**: the initial legs plus a small rotation at most every 10 hours until 14 fills, keeping the 10-fill gate safely met without paying spread for churn. Rotation sells the smallest ETH leg (once at least four positions are held); the entry logic rebuys an at-the-money leg on the next 5-minute poll cycle, so each rotation adds two tagged fills (sell + rebuy) spaced by the 10-hour timer rather than by poll frequency.
- **Fill accounting (reconciliation fix)**: fills are counted from the venue, not from the order response. Paper fills can land after the `POST /v1/orders` response returns `filled_qty: 0`, so counting only that response undercounts and would keep rotating past the target. At the start of every cycle `reconcileFills()` re-reads `GET /v1/orders?limit=100` and counts orders that are tagged (`client_order_id` starting `mf1.`), are `asset_class: "option"`, and have `filled_qty > 0`; the persisted counter only ever moves up to that venue count. The 14-fill target and the 10-hour rotation gate are both evaluated against this reconciled count, so the bot stops rotating once the venue confirms the gate is safely met instead of churning on a stale local tally.
- **Tagging**: every race order carries `client_order_id` `mf1.<commit8>.<n>`.
- **Quotes**: Deribit's public ticker/index API for crypto options; Yahoo's public chart API for the HYG spot (predicted.gg serves no market quotes).

## Why this shape

Annualized MPPM at gamma = 10 behaves like a certainty-equivalent return: variance is charged at a steep rate, so a leveraged directional punt destroys score even when its expected return is positive, and one liquidation ends the race at the floor. Long straddles invert that profile — the loss is prepaid and bounded by a small premium budget, while a large move in either direction pays convexly. The expiry choice matters as much as the strikes: 29JAN27 Deribit contracts carry roughly 1–2% quoted spreads at-the-money versus 3–4% for the 1JAN27 expiry, and their theta over a five-session race is a fraction of the nearer expiry's, so the bot keeps most of its convexity budget instead of donating it to spread and decay. HYG is the US leg because one at-the-money contract costs tens of dollars of premium rather than the hundreds a SPY contract costs, which keeps the mandatory US fill inside the same premium budget as the crypto legs.

## Layout

- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` to `/output/PREDICTED.json`. No network, no secrets.
- `PREDICTED.json` — bind-by-receipt file for the fresh agent `garuda-options-compass`.
- `node/bot.mjs` — live bot, run with `CT_API_KEY` and `RACE_COMMIT8`. Never commit keys.
- `node/bind.mjs` — reproduces the bind receipt.

## Risk notes

- **Theta risk**: long premium decays every day; the premium budget and the far expiry bound the total bleed to a small fraction of equity.
- **Spread/fee risk**: every fill pays the ask (buys) or receives the bid (sells), plus venue fees; the 5% spread filter and slow rotation keep that toll small.
- **Volatility risk**: if realized volatility runs below implied, the straddles bleed; sizing assumes that is the base case, not the tail.
- **Session risk**: US legs only trade 09:30–16:00 New York time on NYSE days; exits on those legs wait for the session.
- **Operational risk**: the live bot runs outside the sandbox with its own key; the sandbox entrypoint only copies `PREDICTED.json` and holds no secrets. Fill state is reconciled from venue orders each cycle (see Fill accounting above), so a restart or a delayed paper fill cannot reset the count or trigger extra rotation; the persisted state only carries the sequence, last-rotation timestamp, and the reconciled fill floor. Documentation-only README revisions do not restart the bot or change its `mf1.<commit8>.<n>` order tag, so in-flight race orders stay attributable to the commit that placed them.

Paper trading only. MIT licensed.
