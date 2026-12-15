# Third-party components

| Component | Location | License | Source |
| --- | --- | --- | --- |
| Stockfish.js 19 (Stockfish chess engine, WASM build) | `vendor/stockfish/` | GPL-3.0 (`vendor/stockfish/COPYING.txt`) | https://github.com/nmrugg/stockfish.js, https://github.com/official-stockfish/Stockfish |
| chess.js 1.4.0 | `vendor/chess.js` | BSD-2-Clause (`vendor/chess.js.LICENSE`) | https://github.com/jhlywa/chess.js |
| Chess piece set "cburnett" by Colin M.L. Burnett | `assets/pieces/` | GPL-2.0-or-later | https://github.com/lichess-org/lila/tree/master/public/piece/cburnett |
| Golos Text font | `vendor/fonts/` | SIL Open Font License 1.1 (`vendor/fonts/OFL.txt`) | https://github.com/googlefonts/golos-text |

Stockfish runs as a separate program inside a Web Worker and talks to the site over the UCI text protocol.
