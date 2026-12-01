[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Absaa00/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Absaa00/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# Six-Hour Pump.fun Paper Trading Sprint — Momentum Scalper

A deterministic paper-trading bot for pump.fun memecoins, built for the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on [make.fun](https://make.fun). It runs on the house `pumpfun-replay/v2`
template (`agent-fun/replay/v2`): the bot reads bonding-curve events from
stdin, answers each batch with buy/sell orders, and never touches the
network, a clock, or randomness — every run replays byte for byte.

## Strategy

- **Entry — confirmed early momentum only.** A coin must have at least 4
  trades, be up ≥ 8% from its first-seen price, still be printing fresh
  highs (+2% over the previous three prints), and not be extended more
  than +60% (no chasing vertical tops). Tickets smaller than 0.02 SOL are
  skipped — they are not worth the ~1.25% curve fees per side plus
  105,000 lamports of tx fees.
- **Sizing — 0.25 SOL per ticket, max 5 open positions.** Even a total
  wipeout of every open position costs ~12.5% of the 10 SOL capital, far
  inside the 50% max-drawdown guardrail.
- **Exits — take-profit +22%, stop-loss −10%, trailing stop** (arms at a
  +12% peak, sells after giving back 8 points), **or a 1500-slot max
  hold** — memecoins rot fast, never marry a bag. A 300-slot cooldown
  after any exit stops re-buying into the same dump.
- **Breadth — the guardrail needs round trips of ≥ 0.01 SOL on ≥ 20
  distinct coins.** Quick exits and up to 5 concurrent slots keep the
  bot rotating through new coins instead of sitting on a few bags.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` wire shim.
- `.makefun/owner.json` — claim file naming the entry wallet.

## License

MIT — see [LICENSE](LICENSE).
