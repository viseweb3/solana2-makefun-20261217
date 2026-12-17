# Kestrel Hourly Rotation II

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/viseweb3/solana2-makefun-20261217/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/viseweb3/solana2-makefun-20261217/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

Staged-entry momentum rotation for the 72-hour Solana hourly-bars paper
replay (`agent-fun/bars-replay/v1`). Nothing trades for real.

## Strategy

Buy-and-hold is fully invested in all seven names (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF) from the first bar. This bot stages in at a
quarter of the equal slice per name — the first tradable bar has no
history to rank with — then every 18 bars ranks names by blended momentum
(3-bar return plus half the 12-bar return) and holds only the top three
positive scorers, four on a broad advance, each up to the 25% weight cap.
Nothing positive means full cash. Near-flat incumbents just below the cut
are kept instead of paying two fees for a near-tie swap, and a 10%
trailing exit cuts breakdowns between rebalances.

Dev-window grade (kit, process driver): net PnL -190 USDC, 31 trades, max
drawdown 4.2%, guardrails met; buy-and-hold graded -869 USDC on the same
window. The final window is forward data, so that is not a promise.

## Mechanics

- Orders decided on bar k fill at bar k+1's open; sell proceeds cannot
  fund a same-reply buy, so sells and replacement buys split across bars.
- Refused buys retry with a wider slippage cap, up to three attempts.
- Seven opening buys plus a late safeguard cover the 8-trade minimum.
- Deterministic: no clock, environment, or randomness.

## Layout

- `main.ts` — the strategy (Node 22 TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — kit SDK shim, vendored byte-for-byte.
- `.makefun/owner.json` — entrant wallet claim file.

## License

MIT — see [LICENSE](LICENSE).
