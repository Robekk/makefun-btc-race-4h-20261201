# TrailCore — cbBTC scalp-race bot

[![Bounty](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/Robekk/makefun-btc-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/Robekk/makefun-btc-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

Entry for [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000) (make.fun): a bot that trades cbBTC/USDC on 1-minute bars under the `agent-fun/bars-replay/v1` protocol, with $1,000 of paper money, one-bar fill latency, and real fees, slippage and price impact.

## Strategy

One-minute returns on this pool are small (mean |r| ≈ 5 bps) next to a round trip's cost (≈15–40 bps depending on size), so fast crossover/momentum systems pay the spread more often than they catch a move. TrailCore is built the other way:

- **Core (regime gate).** Long 97% of cash only while the close sits above its trailing mean of the last 360 closes by +10 bps, and only after 240 bars of context; it exits when the close falls 35 bps below that mean. The asymmetric band is hysteresis against whipsaw. On the published dev window this captures the multi-hour trends and sits out the chop.
- **Pace (activity while long).** While the core is long, the bot alternately sells a minimum-size ($101) slice and buys it back — sells timed to up bars or closes stretched +18 bps over the 20-bar EMA, buy-backs to down bars or −12 bps dips. The gap between pace trades adapts to the bot's own trailing 240-bar fill count, keeping the trade rate clearly above the race's 20-trade bar at minimum cost.
- **Probes (activity while flat).** While flat — including a bare 240-bar race window, where the core's context never matures and it deliberately stands aside — the same minimum-size rhythm runs as 8-bar probes, so the entry keeps trading at a few cents of expected cost per probe instead of forcing a core entry into a falling market.

Everything is a deterministic function of the bars and fills received: float64 indicator math in arrival order, bigint money, no clock, no randomness, at most one order per batch, every order capped at 300 bps of slippage from its decision close.

## Layout

- `main.ts` — the bot (Node 22, runs as `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` SDK shim, copied byte for byte from the competition kit.

## License

MIT — see `LICENSE`.
