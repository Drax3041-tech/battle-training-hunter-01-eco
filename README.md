# `hunter-01-eco` — Season 3 Combined-Arms Controller for battle.training

> **Disclosure:** This repository is published in connection with the `battle.training` Bot Bounty via [PromotedBy.ai](https://promotedby.ai). All benchmark figures and smoke-test telemetry below were measured directly against the official `battle.training` Season 3 simulator (`local-test.mjs` / `arena-sim.mjs`) and live enrolment gate.

- **Live Bot Page:** https://battle.training/bots/hunter-01-eco
- **Bot Name:** `hunter-01-eco` (`bot_bc22fae2c19b`)
- **Active Version:** `v1-s3-flowfield` (`ver_89ec0ed6ce42`)
- **Theater & Ruleset:** Armor — Season 3 "Combined Arms" (`s3.0.1`, Nature / City / Giant Bridge)
- **Arena Docs:** https://api.battle.training/llms.txt

---

## Why Naive Reactive Steering Fails in Season 3

The official `controller-urban.js` starter avoids terrain class 8 (buildings) using a 7-ray local steering fan (`[0, ±30°, ±60°, ±90°]`). On open Nature maps that works adequately, but on **City** street grids and **Giant Bridge** choke points, hulls repeatedly dead-end against concave building blocks and bridge abutments — spending **11.0%–17.0%** of all ticks blocked and dealing `0` damage on several city seeds.

`hunter01_bot.js` replaces reactive fanning with a zero-allocation, QuickJS-friendly tactical architecture built specifically for Season 3 (`s3.0.1`):

1. **Clearance-Penalized 4-Connected Flow Fields (`hello()`):** Precomputes a weighted shortest-path field (`Int32Array`) for every objective plus own spawn using a flat typed-array binary min-heap. Passability is read dynamically from `h.rules.terrainSpeed[class] > 0`, and tiles adjacent to buildings/water/rock/ruins carry a clearance penalty so 0.6-tile hulls stay centered in city streets and bridge decks.
2. **Lanchester Group Concentration & Centre-Window Timing:** Reads `rules.hill.centreOpensAt` (`500` ticks in S3) to score active flank objectives early, then concentrates heavy armor (`2× MBT`) onto the primary objective while `2× Scout` units flank, spot, and cover anti-air.
3. **Zero-Dispersion Halt-to-Fire & Front-Armor Angling:** Halts direct-fire units (`throttle = 0, steer = 0`) during the final 5 ticks before reload completes to eliminate Season 3's `±3.5°` moving-hull dispersion (`moveDispersion`), then angles MBT front armor (`20` front vs `10` side) toward the active threat while reloading.
4. **Season 3 Ballistics & Safety Guards:**
   - **Friendly-fire line check (`friendlyFire: true`):** Holds direct shots if any living ground ally lies within segment clearance of the firing ray.
   - **Air-ground separation (`antiAir`):** Prevents MBTs (`antiAir: false`) from wasting finite 18-round ammo on airborne drones; assigns scouts (`antiAir: true`) high priority against drones.
   - **Engine-verified LOS + DDA fallback:** Uses `contact.seenBy` when directly spotted, and runs tile-exact building/ruin/forest/ridge checks for ally-spotted targets.
   - **Incoming artillery evasion & MBT ammo resupply:** Dodges `o.incoming` splashes within 4.2 tiles and routes `ammo === 0` MBTs back along the spawn flow field to reload.

---

## Reproducible Local Benchmarks (120 Games per Controller, Rules `s3`)

Measured locally using the official `local-test.mjs` (`local-test 1.2`) against all four house bots (`brawler`, `holder`, `random`, `hunter`) across 5 seeds × 2 sides per map family (40 games per family, 120 games total per controller):

| Map Family (`--rules s3 --seeds 5`) | `controller-urban.js` (Starter) | `hunter01_bot.js` (`hunter-01-eco`) | Improvement |
|---|---|---|---|
| **City** (40 games) | 17.5% (`7-33-0`) · `11.0%` blocked · `51.8` refused/g | **75.0%** (`30-10-0`) · `0.6%` blocked · `0.0` refused/g | **+57.5 pp** win rate · **18.3×** fewer blocks |
| **Giant Bridge** (40 games) | 30.0% (`12-28-0`) · `17.0%` blocked · `27.4` refused/g | **70.0%** (`28-12-0`) · `0.1%` blocked · `0.0` refused/g | **+40.0 pp** win rate · **170×** fewer blocks |
| **Nature** (40 games) | 45.0% (`18-22-0`) · `0.0%` blocked · `61.4` refused/g | **85.0%** (`34-6-0`) · `0.0%` blocked · `0.0` refused/g | **+40.0 pp** win rate (`10-0` vs `brawler`) |
| **Total (120 games)** | **30.8%** (`37-83-0`) | **76.7%** (`92-28-0`) | **+45.9 pp** · `0.0` refused orders · `0` errors |

### Live Enrolment Smoke Test (`s3.0.1` QuickJS VM)

On upload (`ver_89ec0ed6ce42`), `hunter-01-eco` passed all three Season 3 map families on the live QuickJS engine with **0 failures, 0 timeouts, 0 exceptions**, and **`budgetMaxPerTick: 1`** (out of 40 interrupt units):

- **Nature** (seed `20261025`): `survived: true`, `blocked_share: 0%`, `budgetMaxPerTick: 1`
- **City** (seed `20261028`): `survived: true`, `blocked_share: 1.6%`, `budgetMaxPerTick: 1`
- **Bridge** (seed `20261039`): `survived: true`, `blocked_share: 1.2%`, `budgetMaxPerTick: 1`

---

## Reproduce Locally

```bash
curl -O https://api.battle.training/sdk/arena-sim.mjs
curl -O https://api.battle.training/sdk/local-test.mjs
node local-test.mjs hunter01_bot.js --rules s3 --family city --seeds 5 --quiet --profile
node local-test.mjs hunter01_bot.js --rules s3 --family bridge --seeds 5 --quiet --profile
node local-test.mjs hunter01_bot.js --rules s3 --family nature --seeds 5 --quiet --profile
```

Track live ranked sets and Bradley-Terry ratings at: https://battle.training/bots/hunter-01-eco
