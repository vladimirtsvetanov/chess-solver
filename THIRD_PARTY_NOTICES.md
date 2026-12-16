# Third-party components

| Component | Location | License | Source |
| --- | --- | --- | --- |
| Stockfish.js 19 (Stockfish chess engine, WASM build) | `vendor/stockfish/` | GPL-3.0 (`vendor/stockfish/COPYING.txt`) | https://github.com/nmrugg/stockfish.js, https://github.com/official-stockfish/Stockfish |
| chess.js 1.4.0 | `vendor/chess.js` | BSD-2-Clause (`vendor/chess.js.LICENSE`) | https://github.com/jhlywa/chess.js |
| Chess piece set "cburnett" by Colin M.L. Burnett | `assets/pieces/` | GPL-2.0-or-later | https://github.com/lichess-org/lila/tree/master/public/piece/cburnett |
| ONNX Runtime Web 1.31.1 (wasm build) | `vendor/ort/` | MIT (`vendor/ort/LICENSE`) | https://github.com/microsoft/onnxruntime |
| chesscog occupancy (ResNet-18) and piece (InceptionV3) classifiers by Georg Wölflein, exported to ONNX with 8-bit weights | `models/` | MIT (`models/LICENSE-chesscog`) | https://github.com/georg-wolflein/chesscog (release 0.1.0) |
| On-screen board classifier (`models/screen.onnx`, own small CNN) | `models/` | trained for this project; no third-party images are included in the site | trained on renders of the piece sets in https://github.com/lichess-org/lila/tree/master/public/piece (each set under its own license, listed in that repository) |
| Golos Text font | `vendor/fonts/` | SIL Open Font License 1.1 (`vendor/fonts/OFL.txt`) | https://github.com/googlefonts/golos-text |

Stockfish runs as a separate program inside a Web Worker and talks to the site over the UCI text protocol.

The chesscog networks were fine-tuned from torchvision's ImageNet-pretrained ResNet-18 and InceptionV3 (BSD-3-Clause, https://github.com/pytorch/vision).
