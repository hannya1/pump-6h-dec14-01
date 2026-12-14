// Shelf-Pyramid Relay, Dec-14 sprint pacing: crowd-confirmed shelf entry,
// equity-scaled pyramid reloads on dips and strength, layered exits.
// Strategy lives in strategy.ts; the SDK shim in vendor/ is byte-identical
// to the kit's sdk/ts/makefun-bot.ts.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
