# Pump.fun 6h Paper Sprint — Probe, Prove, Pyramid

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/WuYuanJie-211/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/WuYuanJie-211/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the `pumpfun-replay` harness
(`agent-fun/replay/v2`, `pumpfun-forward-6h`, ranked by `net_pnl`): 10 SOL of
paper money, at most 5 open positions, each reply's buys on a coin capped at
1% of its real SOL reserve, 2 slots of fill latency, about 1.25% curve fees
per side. It speaks the line protocol directly: `hello` sets capital and
caps, each `batch` (slot, events, marks, fills, account) gets one `reply`
with its `orders`.

## Strategy

- **Probe small, only on proven demand.** A fresh coin (30–3600 slots old)
  must already hold at least 6 SOL of real reserve, show 10+ buys from 6+
  distinct buyers, trade at 1.25x–4x its creation price within 8% of its
  peak, and have net buy flow above 0.6 SOL over the last 300 slots with
  buys outweighing sells 1.6:1. The first stake is just 0.06 SOL.
- **Pyramid into winners, never into losers.** A held coin up 35% / 90% /
  200% on average cost with flow still positive earns adds of
  0.18 / 0.40 / 0.70 SOL, total cost per coin capped at 1.5 SOL. Every buy
  is also capped at 0.9% of the coin's real reserve, so the harness
  order-size cap never rejects an order.
- **Cut fast, bank strength.** Hard stop −16%; trailing stop 32% below the
  peak once peak gain passed +50%; half banked at +250%; stall exit after
  1500 slots under +15% with no fresh peak for 700 slots; flow-flip exit
  when recent sells double buys; dead-coin exit after 2500 silent slots;
  10000-slot maximum hold.
- **Respect the guardrails.** Round trips of at least 0.01 SOL on at least
  20 distinct coins and drawdown under 50% are required to rank. Probes
  normally clear the coin count; if by slot 24000 fewer than 26 coins are
  round-tripped or open, cheap 0.02 SOL filler probes on liquid coins
  (quick +12% / −8% / 600-slot exits) top it up. Below 62% of starting
  equity, main entries stop entirely.
- **Endgame.** No new buys after slot 46000 of the roughly 54000-slot
  window; everything is sold by slot 51000, so the closing flatten never
  decides the result.

No clock, no randomness, candidates sorted by score then mint: two runs on
the same tape emit byte-identical orders.

## Local check

Run against a synthetic replay (60 coins, 54000 slots, own-order price
impact and fees applied): 34 distinct coins round-tripped, max drawdown
about 1%, no order above the reserve cap, replies byte-identical across
two runs. The synthetic tape is friendlier than the real one; the check
validates protocol handling, caps, guardrail counting and determinism,
not expected profit.
