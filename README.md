# Two Dollars, One Replay

[![Competition](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/maelaozera/two-dollars-one-replay/rank.svg)](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/maelaozera/two-dollars-one-replay/reward.svg)](https://make.fun/c/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

Bot paper-trading Node 22 (stdlib saja, tanpa network) untuk replay rantai pump.fun, dijalankan dengan modal awal 10 SOL. Bot ini berburu breakout yang ketat, membatasi risiko dengan stop-loss 6,5% dan take-profit parsial, menjaga maksimal 5 posisi terbuka, dan menyebar ke sedikitnya 20 mint berbeda agar memenuhi guardrail kompetisi.

## Strategy

Hanya beli coin dengan real SOL reserve minimal 20, setidaknya 15 pembeli berbeda, dan harga sudah minimal 2x harga saat dibuat. Setiap posisi memakai stake 0,4 SOL. Stop-loss 6,5% memotong kerugian lebih awal, take-profit parsial mengamankan keuntungan saat harga naik, dan semua keputusan deterministik sehingga dua eksekusi menghasilkan action log yang byte-identik.

## Files

- `main.ts` — entry point bot dan loop replay.
- `strategy.ts` — logika breakout ketat, stop-loss, dan take-profit.
- `vendor/makefun-bot.ts` — runtime replay yang disediakan kompetisi.
- `LICENSE` — lisensi MIT.
