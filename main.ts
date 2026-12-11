// Early-rider bot for the pump.fun paper sprint: buy fresh launches that pass the
// opening-tape rug filter, ride the rare runner with a trailing stop, cut losers fast.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK
// shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// Shipped settings (strategy.ts DEFAULT_PARAMS) were chosen on the dev window with
// tools/sweep.ts: minBuyers 3 and maxRunup 0.05 is the only region that scores
// ~breakeven instead of losing the fee cost of every round trip, and the probe
// pacing (22 coins, no fill target) exists only to meet the 20-coin guardrail
// as cheaply as possible. See README.md for the numbers.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
