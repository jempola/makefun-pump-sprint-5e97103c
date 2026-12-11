# Early Rider — Pump.fun Paper Sprint

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/jempola/makefun-pump-sprint-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/jempola/makefun-pump-sprint-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`). It buys fresh launches that pass an opening-tape rug
filter, cuts each loser at a small fixed loss, and lets the rare runner ride
with a trailing stop instead of capping it with a low take-profit.

## Strategy

On pump.fun almost every new coin dumps, but a small share runs far. The edge
is therefore not in picking winners up front — it is in buying many cheap
lottery tickets early, cutting each loser fast, and letting the rare runner
ride. A fixed 15% take-profit (the usual sniper shape) truncates exactly the
right tail that pays for all the small losses, so this bot's take-profit is
far away and the trailing stop does the work.

**Entry** — every coin is watched from its `CreateEvent`. A buy is decided
only while the coin is 1–12 slots old and only if all of these hold:

- real SOL reserve between 0.3 and 30 SOL;
- the creator's own buy in the create slot is at most 2.5 SOL, and the
  creator has not sold;
- at least 3 distinct non-creator buyers and at least 2 trades seen;
- net SOL flow (buys minus sells) of at least 0.05 SOL;
- price at most 5% above the create price — buy *before* the launch pump,
  never chase it;
- no single non-creator sell larger than 50% of the real reserve before it.

One stake of 0.05 SOL per coin (in practice the 1%-of-reserve cap makes the
first buy much smaller, 0.005–0.01 SOL on a fresh curve), at most 5 positions
at once, at most 2 SOL of cost deployed in total. Buys are capped at 1% of the
coin's real SOL reserve (the harness cap, with a 3% safety margin).

**Exit** — a position is sold whole on the first of:

- stop loss: liquidation value below 80% of cost (fees included);
- take-profit: value above 4× cost;
- trailing stop: once value is up 20% over cost, exit on a 15% fall from the
  best value seen;
- hold limit: 900 slots;
- the coin goes quiet (no trade for 600 slots);
- the creator sells while the position is held.

A curve that completes is closed by the replay at its final reserves — that is
where the big wins live.

**Guardrail pacing** — the run must end with round trips of at least 0.01 SOL
on at least 20 coins. The main leg only finds ~6 such coins on the dev
window, so when the bot's own coins lag a pace set in block time (22 coins
over 6 hours), it buys a tiny 0.01 SOL probe of a liquid curve and sells it
as soon as the buy lands. Probes are paced on coins only — the guardrail
counts coins, not fills — and a probe only opens on a coin whose net SOL flow
over the last 10 slots is non-negative. Probes cost about 0.0007 SOL each in
fees and adverse moves, cheap insurance for the guardrail.

Everything is deterministic: no clock, no randomness, no I/O. The two graded
executions therefore produce byte-identical action logs.

## Backtest (dev window, kit's own engine)

Dev window: 24 h of pump.fun chain data (2026-11-02 → 2026-11-03), 1,222
coins, 128,058 events. Numbers from `tools/backtest.ts` (local port of the
harness engine; the grader's own engine scores the entry):

| Bot | Net PnL | Fills | Coins | Trips | Wins | Max DD |
| --- | --- | --- | --- | --- | --- | --- |
| hold-cash | 0.0000 SOL | 0 | 0 | 0 | — | 0.000 |
| equal-weight | −0.0193 SOL | 5 | 5 | 5 | 0 | 0.009 |
| pilot momentum | −9.3873 SOL | 410 | 48 | 80 | 5 | 0.950 |
| pilot reversion | −4.0164 SOL | 2,316 | 198 | 424 | 111 | 0.489 |
| pilot sniper | −0.4887 SOL | 848 | 354 | 354 | 45 | 0.053 |
| **early-rider (this bot)** | **−0.0125 SOL** | **50** | **25** | **25** | **3** | **0.001** |
| early-rider, main leg only (no probes) | +0.0004 SOL | 12 | 6 | 6 | 2 | 0.000 |

Honest reading: this dev window is brutal — every kit pilot loses on it, and
this bot's full run is still slightly negative. What the numbers do show is
that the structure is sound: the main leg is the only trading bot on this
window that scores positive (+0.0004 SOL over 6 round trips, both window
halves: +0.0010 / −0.0006), and the full run has the smallest drawdown of any
trading bot (0.13%) with zero rejected orders and zero failed transactions.
The −0.0125 SOL is almost entirely the price of the guardrail: 19 probe
round trips at ~0.0007 SOL each so the run clears 20 coins. The final window
is six hours of fresh data recorded after entries close, so no dev-window
number is a forecast; the choices that matter are the robust ones — buy
before the pump, cut losers at −20%, let runners ride with a trailing stop,
cap total exposure at 2 SOL, and meet the guardrail as cheaply as possible.
Note the baselines that look better than −0.0125 do not meet the guardrail:
hold-cash trades 0 coins and equal-weight only 5, so both would rank below
every guardrail-meeting entry on the final window.

Parameter choice: `maxRunup`, `minBuyers`, `minNetSol`, `maxDevBuySol`,
`minRqSol` and `maxAge` were swept with `tools/sweep.ts` over the dev window
(96 combinations, each scored as the mean over four failed-transaction draws,
with both window halves shown). The shipped settings sit in a flat region of
that grid, not at a single sharp peak: `minBuyers` 3 with `maxRunup` 0.05 is
the only region that scores ~breakeven instead of losing the fee cost of
every round trip. Two ideas were tried and rejected on the evidence:
pyramiding into strength (all three variants lost more than no adds) and
riding coins near completion (completions happen at exactly 85 SOL of real
reserves, but usually in a single trade that jumps straight past the
threshold, so by the time a coin looks near completion it has already
completed — and the non-completers that reach 50 SOL collapse ~85%).

## How it runs

The grader runs `node /bot/main.ts` (Node 22, TypeScript run as-is). The bot
speaks `agent-fun/replay/v2` on stdin/stdout through the vendored SDK shim
(`vendor/agentfun-bot.ts`, a byte-identical copy of the kit's
`sdk/ts/makefun-bot.ts`). No network, no environment secrets, no dependencies
beyond the Node standard library.

To grade locally (from the kit directory, with this repository checked out
beside it):

```sh
node tools/backtest.ts <kit dir>
node tools/sweep.ts <kit dir> '{}' '{"stopLoss":[0.1,0.2,0.35]}'
```

(`tools/` is scratch used during development; it is not part of the entry.)

## Files

- `main.ts` — entrypoint: runs the strategy with its default parameters.
- `strategy.ts` — the whole strategy: opening-tape filter, exits, probes.
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `README.md` — this file.
- `LICENSE` — MIT.
- `.makefun/owner.json` — the payout wallet.
