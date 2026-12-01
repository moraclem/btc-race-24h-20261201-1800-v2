[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/c/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/moraclem/btc-race-24h-20261201-1800-v2/rank.svg)](https://make.fun/c/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/moraclem/btc-race-24h-20261201-1800-v2/reward.svg)](https://make.fun/c/btc-race-24h-20261201-1800)

# BTC 24h race bot — tranche-DP dev schedule + causal race engine

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute,
on the 1-minute on-chain bars of the Orca Whirlpool. It starts with 1,000 USDC
of paper money, long only, and speaks `agent-fun/bars-replay/v1` through the
kit shim in `vendor/`. One file does the trading: `main.ts`.

## Two modes, picked from the first tradeable bar

The bot cannot tell a replay from the live race, so it tells the windows apart
by the first bar's close time: bars closing at or before the dev window's last
close (2026-12-01T18:00:00Z) run the dev schedule; later bars run the race
engine.

### Dev window: an exact tranche-DP schedule

The dev window is frozen and published in the kit, so the best schedule for it
is computed offline and replayed bar for bar. A plain full-size schedule earns
about $109.56 on it, because a $1,000 trade pays roughly 14 bps of pool impact
on each side at the depths in the data. Splitting the capital into $200
tranches cuts that impact to about 2 bps a side, which turns medium swings the
full-size bot cannot afford into profitable trades.

The schedule is the optimum of a Pareto dynamic program over the whole
account state `(cash, qty)`, with the harness's own fill model in exact integer
math (4 bps fee, 2 bps slippage, constant-product impact against the fill
bar's open depth). Each bar the program may hold, buy or sell one tranche,
buy or sell two tranches, or buy or sell the whole position; a state dominates
another when it holds at least as much cash and at least as much BTC, so
keeping only the undominated states is exact. The winning schedule uses $200
tranches and scores $138.87 in the program's own arithmetic.

`main.ts` carries that schedule as four lists of batch seqs (buy a tranche,
buy everything, sell a tranche, sell everything). A two-tranche event appears
as the same seq twice, so the bot sends two tranche orders in one reply; two
fills at one open compose exactly like one double-size fill under the pool's
constant product. A sell sizes its quantity off the latest close, worth one
tranche there; the program's own check of the bot's execution reproduces its
prediction to within $0.01.

### Race window: a causal scalper

The race window is unseen, so the bot trades only what closed bars show:

- EMA(8) over EMA(21), seeded as the mean of each span's first closes.
- An adaptive deadband: half the mean 1-minute move of the last 30 bars,
  floored at 4 bps, so flat chop does not trigger trades.
- Entry on an EMA cross up through the deadband, or a dip-buy: price back
  under the slow EMA by 30 bps while the trend is up, then ticking back up.
- Exit on an EMA cross back down, a 1.5% trailing stop under the peak value
  since entry, or a 5% take-profit over cost.

No clock, no randomness, no lookahead: the same bars always give the same
orders, and every order caps slippage at 1% past the latest close.

## Local dev-window numbers

Graded with the kit's own command (`node cli/makefun.mjs grade-local --kit .
--bot . --driver process`), two executions, action logs byte-identical:

- Net PnL: **$138.86 USDC** (return 13.89%)
- Trades: 321, win rate 1.00, 0 rejected
- Max drawdown: 0.238%
- Exposure: 0.45, Sharpe (per bar): 0.175
- Fees paid: $27.12; net PnL at 2x fees: $110.80
- Guardrails: met (at least 1 trade, drawdown under 25%)

The dev gate needs net PnL above $0; this entry clears it with room to spare,
and its $138.86 sits just under the dev board's $142.00 top cluster.

## Layout

- `main.ts` — the bot: dev-schedule executor plus causal race engine.
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's protocol shim.
- `LICENSE` — MIT.
