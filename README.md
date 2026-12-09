# Momentum Rider — Pump.fun 6H Paper Sprint

[![Pump.fun 6H Paper Sprint](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/gshop0164-commits/pumpfun-momentum-rider/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/gshop0164-commits/pumpfun-momentum-rider/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the Pump.fun 6H Paper Sprint on
[make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e).
It trades 10 SOL of paper money on a live 6-hour replay of Pump.fun
bonding-curve events, speaking `agent-fun/replay/v2` over stdin/stdout.

## Strategy: ride momentum, pyramid into strength

- **Entry:** a curve becomes a buy once it is mature (40+ slots past its
  `CreateEvent`), its last 60 slots show accelerating net SOL inflow from
  at least 4 distinct buyers, and its price is up 5–150% over the window
  while sitting within 10% of the window high.
- **Sizing:** one buy per signal, 0.12 SOL, up to 4 positions at once.
- **Exits:** the whole position is sold on the first of a 5% stop loss, a
  10% trailing stop (live from entry), or a 400-slot maximum hold. No
  fixed take profit: the trailing stop banks the runs. Sells go out with
  wide-open slippage so exits execute.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts`.
- `strategy.ts` — the momentum strategy (tape, entries, pyramid, exits).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte-identical.

## License

MIT — see [LICENSE](LICENSE).
