# Pump.fun Second-Wave Breadth Bot

Deterministic paper-trading bot for the make.fun `pumpfun-replay/v2`
harness (`agent-fun/replay/v2`), ranked by net PnL on a 6-hour pump.fun
replay window. Paper money only; no real funds are traded.

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/silver-wren-74/pumpfun-dec14-sprint-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/silver-wren-74/pumpfun-dec14-sprint-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

## Strategy

- **Second-wave breadth entry.** A new coin must attract at least 35 distinct
  buyer wallets within its first ~90 slots, hold at least 5 SOL of real
  reserve, not yet be up more than 1.7x from its first price, not be more
  than 15% off its peak, and show buy-dominated recent flow (>= 60% of
  recent volume). Broad demand, not one wallet painting the tape.
- **Small, capped stakes.** At most 0.32 SOL and at most 95 bps of the real
  reserve (the harness cap is 100 bps), one attempt per coin, at most 5 open
  positions.
- **Fast exits.** Take profit at +35%, stop loss at -10%, a trailing stop
  that arms at +20% and exits 12% below the peak mark, and a 150-slot time
  stop.
- **Guardrail probes.** If fewer than 20 coins have round-tripped
  (>= 0.01 SOL) after 5,000 slots, tiny 0.012 SOL probes on liquid coins
  bank the round-trip guardrail at minimal cost.
- **Deterministic.** No clock, no randomness; candidates are sorted by score
  then mint, so both grading executions produce identical action logs.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the types). The bot reads
hello/batch/done JSON lines on stdin and answers each batch with one reply
line of orders echoing the batch seq.

## License

MIT — see `LICENSE`.
