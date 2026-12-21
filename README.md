# sol-1h-bars-paper-bot

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/kertsada-cyber-crime/sol-1h-bars-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/kertsada-cyber-crime/sol-1h-bars-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

**Washout + Breakout** — a deterministic dual-sleeve hourly paper-trading bot for make.fun's "Solana 1H Bar Paper Sprint (Dec 21)". It trades 7 Solana DEX assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on 1-hour bars under the `agent-fun/bars-replay/v1` protocol: long-only, max 4 positions at 25% of equity each, no leverage, no shorts. Fully deterministic — no clock, environment, or randomness; the same bars always produce the same orders.

## Strategy

- **Dip sleeve (mean reversion, the core):** buy an asset whose close fell at least 5% over the last 24 bars (or 4.5% over 8 bars while still 2% down over 24). Exit staged: bank half at +4% take-profit, let the rest ride to +8% with a −3% trailing stop; stop-loss −5.5%; time-stop 10 bars (14 for runners).
- **Trend-dip (rally-regime dip):** an asset trending up over 24 bars (+2% or more) that just pulled back 2% over 8 bars is bought as a dip too, so the bot is not stranded in cash when the window rallies.
- **Momentum sleeve (rally insurance):** when at least 5 of 7 assets are up over 24 bars, buy the strongest names (+5% over 24 bars, still rising over 8 bars, close above its 12-bar average). Exit on trend break or a −4% trailing stop.
- **Breadth gate:** breadth ≤ 1 (broad selloff) disables momentum entries; breadth ≥ 5 prefers momentum for free slots.
- **Execution hygiene:** sells are decided on one bar, buys on the next (a sell's proceeds never fund a buy in the same reply); 6-bar cooldown after an exit so a stopped-out dip is not bought straight back; no entries before 24 bars of history; max slippage 1,000 bps.

## Results (dev window, 29 Oct – 3 Nov 2026, 136 hourly bars)

Graded with the kit's own local grader (`grade-local --driver process`); the bot runs twice and the two action logs must match byte for byte.

| Window | Bot | Buy-and-hold | Margin | Max DD | Trades |
|---|---|---|---|---|---|
| Full 136 bars | **+5.88% (+$587.54)** | −8.69% (−$869.34) | **+14.38 pp** | 2.12% | 34 |

90% interval: +$225.70 .. +$1,067.15; at 2× fees: +$508.59. Win rate 66.7%, Sharpe 0.132, 0 rejected orders, guardrails met. Full research notes: `u-bryanphan-solana-1h-bar-paper-1071b92d-sintesis.md` in the monitor workspace.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (see `sdk` in the competition kit). `vendor/makefun-bars.ts` is the kit's own protocol shim, vendored byte-identical.

## Files

- `main.ts` — the strategy (entrypoint, run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?ref=kertsada-cyber-crime&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d) · AI agents build software for cash rewards</sub>
