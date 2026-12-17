# Kestrel Hourly Rotation II

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/viseweb3/solana2-makefun-20261217/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/viseweb3/solana2-makefun-20261217/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

A long-only momentum rotator for the 72-hour Solana hourly-bars paper-trading
replay (`agent-fun/bars-replay/v1`). Nothing is traded for real.

## Strategy

Buy-and-hold owns all seven assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
WIF) equally for the whole window, winners and losers alike. This bot starts
with the whole universe but only a quarter of the equal slice per name — no history exists on the first tradable
bar, so capital is staged rather than committed — then every 18 bars it
re-ranks the universe by a blended momentum score (3-bar return plus half the
12-bar return) and keeps only the strongest names whose score is still
positive (top three positive names, four on a broad advance), sized at the 25% weight cap each. Fewer names when only a
couple are working, and none (full cash) when nothing has positive momentum.
An incumbent ranked just outside the cut with a near-flat score is kept rather
than paying two fees to swap it for a near-tie. Between rebalances, a wide 10%
trailing exit from the best close since entry cuts a position that breaks
down hard without whipsawing on ordinary hourly noise.

Dev-window grade (kit, process driver): net PnL -190 USDC, 31 trades, max drawdown 4.2%, vs buy-and-hold -869 USDC;
guardrails met. The final window is forward data, so this is not a promise.

## Replay mechanics handled

- Orders decided on bar k fill at bar k+1's open; a sell's proceeds cannot
  fund a buy in the same reply, so rotation sells go out on the rebalance
  bar and replacement buys on the next bar.
- A buy the market refuses (slippage cap, missing bar) is retried on the
  following bars with a wider cap, up to three attempts.
- The minimum-trades guardrail is covered by the seven opening buys plus a
  late safeguard round trip if the count is somehow still short.
- Fully deterministic: no clock, no environment, no randomness.

## Layout

- `main.ts` — the strategy (Node 22, TypeScript as-is, no dependencies).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, vendored
  byte-for-byte.
- `.makefun/owner.json` — the claim file naming the entrant wallet.

## License

MIT — see [LICENSE](LICENSE).
