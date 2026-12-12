# Pump.fun Paper Sprint — Momentum Breakout Bot

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/jmjuve/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/jmjuve/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Paper-trading bot for the make.fun pump.fun replay (`agent-fun/replay/v2`). No real
funds, no wallets, no network, no secrets — it only answers `hello`/`batch`/`orders`
messages on stdin/stdout via the vendored SDK shim in `vendor/makefun-bot.ts`.

## Strategy

Momentum breakout with stake discipline and a trailing stop:

- **Entry filters** (mints that traded in the current batch): real SOL reserve
  8–45 SOL, age ≥ 80 slots, price up +8%..+60% over ~250 slots, ≥16 trades and
  ≥10 distinct buyers in the window, buy volume ≥ 2× sell volume and ≥ 4 SOL,
  no single buyer over 45% of buy volume (wash/rug guard), creator not a heavy
  recent seller, one entry per mint ever.
- **Sizing:** 0.06–0.12 SOL by breakout score, capped by the 1%-of-reserve order
  cap and 12% of free cash. Forward returns on the dev window are negative on
  average, so modest stakes are deliberate: survive the decay, let the occasional
  breakout pay.
- **Exits:** hard stop −7%, trailing stop −10% from peak (tightens to −7% once
  up 25%+), take-profit +45%, 1200-slot time stop, stale-curve exit after
  400 slots without a trade.
- **Guardrail pacing:** if distinct coins traded lag one per 2000 elapsed slots,
  small 0.03 SOL fallback entries on liquid active curves keep the 20-coin
  round-trip bar reachable inside a six-hour final.

Deterministic (no clock, no randomness), Node 22 TypeScript, zero dependencies.
Run by the grader as `node main.ts`.
