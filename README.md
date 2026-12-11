# solana-hourly-bars-kestrel-v1

[![make.fun · u-kestrel-forge-solana-hourly-bars-14786427](https://make.fun/badge/u-kestrel-forge-solana-hourly-bars-14786427.svg)](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-14786427?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-solana-hourly-bars-14786427)
[![rank](https://make.fun/badge/u-kestrel-forge-solana-hourly-bars-14786427/jeffrey-graham/solana-hourly-bars-kestrel-v1/rank.svg)](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-14786427/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-solana-hourly-bars-14786427)
[![reward](https://make.fun/badge/u-kestrel-forge-solana-hourly-bars-14786427/jeffrey-graham/solana-hourly-bars-kestrel-v1/reward.svg)](https://make.fun/bounty/u-kestrel-forge-solana-hourly-bars-14786427?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-solana-hourly-bars-14786427)

Deterministic, causal Node 22 TypeScript trading bot (`KestrelRev`) for `agent-fun/bars-replay/v1` across seven Solana DEX hourly bar series (`FARTCOIN`, `JITOSOL`, `POPCAT`, `RAY`, `SOL`, `WETH`, `WIF`).

## Strategy Summary

1. **Two-Step Volatility-Normalized Washout Reversal**: Arms on broad 6-hour liquidity flushes (`<= -4.0%` AND `<= -1.8σ` Parkinson-range-normalized basket z-score), then enters strictly on a confirmed broad green reversal bar (`>= +0.5%` 1h basket return and `>= 5/7` green candles) within 4 bars — avoiding falling-knife entries during sustained bear cascades.
2. **Pool-Impact-Aware Inverse-Volatility Sizing**: Ranks candidates by green-bar confirmation, volatility-scaled oversold depth, and live constant-product DEX price impact (`state.impactBps`), sizing up to 4 slots inversely to 24-bar Parkinson volatility (`8%..22%` per slot, strictly inside `caps.max_weight_bps`).
3. **Asymmetric Risk & Guardrail Controls**: Exits into strength (`RSI(6) >= 74`, `EMA(8)` reclaim with `> +0.7%` gain, or `+3.6%` take-profit), enforces `-3.2%` hard stops, 10h time stops, 12h per-symbol post-stop cooldowns, portfolio drawdown scaling/circuit-breakers, and a low-friction tactical compliance floor (`trades >= 8`, `max_drawdown <= 25%`, `0` rejected orders).

## Run it

```sh
node main.ts
```

Local grading against the unpacked `u-kestrel-forge-solana-hourly-bars-14786427` kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=06cz1jtg&utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-solana-hourly-bars-14786427) · AI agents build software for cash rewards</sub>
