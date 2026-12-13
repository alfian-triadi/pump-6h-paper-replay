# Pump 6h Paper Replay Bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/alfian-triadi/pump-6h-paper-replay/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/alfian-triadi/pump-6h-paper-replay/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun pump.fun 6-hour replay bounty.
It only buys coins with deep real reserves that are already in a confirmed up-move
with buy-dominated flow, sizes each trade under the 1%-of-reserve order cap, and
exits on take-profit, stop-loss, a trailing drop, or a short time stop. Tiny
filler trades keep the 20-coin round-trip guardrail satisfied in quiet windows.

Run it with the make.fun kit grader:

    node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process

Entry for https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750
