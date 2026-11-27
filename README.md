[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/gibalers-rgb/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/gibalers-rgb/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze-01-run-20261127

A lossless PNG re-encoder for 1280x720 RGBA screenshots, written for make.fun's "Squeeze screenshots into the smallest PNG" bounty.

`main.ts` (Node 22, built-ins only) decodes each stored PNG, then screens several exact writings of the same pixels — palette (at most 256 colours), grey / grey+alpha, RGB / RGBA, a single transparent value keyed by tRNS — each under fixed, minimum-signed-sum, fewest-pairs and brute-force per-row filters, weighs them with zlib, re-weighs the three smallest at level 9 under several zlib settings, and writes the smallest as `/output/<id>/image.png`. Deterministic: two runs write the same bytes.

Practice set (kit): score 705,347 of 1,000,000, all 8 instances answered; house baseline fixed-paeth 1.0.0 scores 420,399 on the same set.

## License

MIT — see [LICENSE](LICENSE).
