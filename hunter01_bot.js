// hunter01_bot.js — Original Season 3 ("Combined Arms", s3.0.1) Tactical Controller
// Features:
//  - Map-family-aware combined-arms draft (reads h.draft & h.rules dynamically)
//  - O(V) clearance-penalized 4-connected flow fields computed in hello() via typed-array min-heap
//  - Building-corner avoidance (terrainSpeed[class] > 0) & narrow-corridor unstick recovery
//  - Exact tile-level line-of-fire & forest-depth check (exactBallistics)
//  - Friendly-fire line clearance guard (friendlyFire)
//  - Zero-dispersion halt-to-fire & front-armor hull angling (moveDispersion)
//  - Air-ground weapon separation (antiAir), target leading, artillery dodge, centre-window timing

const FP = 65536;
const FULL = 4096;
const HALF = 2048;
const TWO_PI = Math.PI * 2;
const INF = 0x3fffffff;

let rules, map, side, W, H, N;
let passable;      // Uint8Array(N): 1 if ground hull can enter
let tileCost;      // Uint8Array(N): traversal cost (includes obstacle-adjacency margin)
let objFields;     // Int32Array[] per objective index
let spawnField;    // Int32Array for own spawn (resupply)
let centreIdx = -1;
let centreOpensAt = 0;
let forestStops = 4;
let heightScale = 0.05;

// Per-unit memory between ticks
let stuckTicks;    // Map<id, number>
let escapeSign;    // Map<id, number>
let lastPos;       // Map<id, [x, y]>
let lastSayTick = -999;

function dist(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / TWO_PI) * FULL) & (FULL - 1);
}

function angDiff(a, b) {
  let d = (b - a) & (FULL - 1);
  return d > HALF ? d - FULL : d;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function isTilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passable[ty * W + tx] === 1;
}

function isPointPassable(x, y) {
  return isTilePassable(Math.floor(x / FP), Math.floor(y / FP));
}

// Fast zero-GC typed-array binary min-heap Dijkstra (4-connected)
const HEAP_CAP = 65536;
let hNode, hDist;

function buildFlowField(goalTx, goalTy) {
  const d = new Int32Array(N);
  d.fill(INF);
  // Find nearest passable tile if goal tile itself is impassable
  let gx = clamp(goalTx, 0, W - 1);
  let gy = clamp(goalTy, 0, H - 1);
  if (!isTilePassable(gx, gy)) {
    let found = false;
    for (let r = 1; r <= 6 && !found; r++) {
      for (let dy = -r; dy <= r && !found; dy++) {
        for (let dx = -r; dx <= r && !found; dx++) {
          if (isTilePassable(gx + dx, gy + dy)) {
            gx += dx; gy += dy; found = true;
          }
        }
      }
    }
  }
  const start = gy * W + gx;
  if (!passable[start]) return d;

  let size = 0;
  d[start] = 0;
  hNode[0] = start;
  hDist[0] = 0;
  size = 1;

  while (size > 0) {
    const u = hNode[0];
    const du = hDist[0];
    size--;
    if (size > 0) {
      const ln = hNode[size];
      const ld = hDist[size];
      let i = 0;
      while (true) {
        let l = (i << 1) + 1;
        if (l >= size) break;
        let r = l + 1;
        let sm = (r < size && hDist[r] < hDist[l]) ? r : l;
        if (ld <= hDist[sm]) break;
        hNode[i] = hNode[sm];
        hDist[i] = hDist[sm];
        i = sm;
      }
      hNode[i] = ln;
      hDist[i] = ld;
    }
    if (du !== d[u]) continue;

    const ux = u % W;
    const uy = (u - ux) / W;

    // 4-connected neighbors (strictly respects building corners)
    for (let dir = 0; dir < 4; dir++) {
      const nx = dir === 0 ? ux + 1 : (dir === 1 ? ux - 1 : ux);
      const ny = dir === 2 ? uy + 1 : (dir === 3 ? uy - 1 : uy);
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const v = ny * W + nx;
      if (!passable[v]) continue;
      const nd = du + tileCost[v];
      if (nd < d[v]) {
        d[v] = nd;
        if (size < HEAP_CAP) {
          let i = size++;
          while (i > 0) {
            const p = (i - 1) >> 1;
            if (hDist[p] <= nd) break;
            hNode[i] = hNode[p];
            hDist[i] = hDist[p];
            i = p;
          }
          hNode[i] = v;
          hDist[i] = nd;
        }
      }
    }
  }
  return d;
}

// Check if straight segment between two tiles is clear of impassable obstacles
function segmentPassable(ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / (FP * 0.45)));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    if (!isPointPassable(ax + dx * t, ay + dy * t)) return false;
  }
  return true;
}

// Tile-exact line-of-fire check for direct ballistic guns (buildings, ruins, forest depth, ridges)
function hasCleanLOF(u, tx, ty, isTargetAir) {
  const sx = u.x / FP, sy = u.y / FP;
  const ex = tx / FP, ey = ty / FP;
  const dx = ex - sx, dy = ey - sy;
  const dTiles = Math.hypot(dx, dy);
  if (dTiles < 0.5) return true;

  const steps = Math.min(80, Math.max(2, Math.ceil(dTiles * 2)));
  const sIdx = clamp(Math.floor(sy), 0, H - 1) * W + clamp(Math.floor(sx), 0, W - 1);
  const eIdx = clamp(Math.floor(ey), 0, H - 1) * W + clamp(Math.floor(ex), 0, W - 1);
  const h0 = map.heights[sIdx] + 22; // approximate eye/muzzle height in height units
  const h1 = map.heights[eIdx] + (isTargetAir ? 80 : 18);

  let forestTiles = 0;
  let lastTile = -1;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const cx = Math.floor(sx + dx * t);
    const cy = Math.floor(sy + dy * t);
    if (cx < 0 || cy < 0 || cx >= W || cy >= H) return false;
    const idx = cy * W + cx;
    if (idx === lastTile) continue;
    lastTile = idx;

    const terr = map.terrain[idx];
    // Buildings (8) and ruins (6) block ground shells
    if (terr === 6 || terr === 8) {
      if (!isTargetAir) return false;
      // Tall buildings block low air shots too; check height
      if (map.heights[idx] > h0 + (h1 - h0) * t + 10) return false;
    }
    if (terr === 1 && !isTargetAir) {
      forestTiles++;
      if (forestTiles >= forestStops) return false;
    }
    // Terrain ridge check
    const rayH = h0 + (h1 - h0) * t;
    if (map.heights[idx] > rayH + 6) return false;
  }
  return true;
}

// Friendly-fire line check (S3 friendlyFire: true)
function friendlyInLine(shooter, tx, ty, allies) {
  const vx = tx - shooter.x;
  const vy = ty - shooter.y;
  const len2 = vx * vx + vy * vy;
  if (len2 < 1) return false;
  for (let i = 0; i < allies.length; i++) {
    const a = allies[i];
    if (!a.alive || a.id === shooter.id || a.kind === "drone") continue;
    const wx = a.x - shooter.x;
    const wy = a.y - shooter.y;
    const t = (wx * vx + wy * vy) / len2;
    if (t <= 0.02 || t >= 0.98) continue;
    const px = shooter.x + vx * t;
    const py = shooter.y + vy * t;
    const aSpec = rules.units[a.kind];
    const pad = (aSpec && aSpec.radius ? aSpec.radius : FP * 0.6) + FP * 0.55;
    if (Math.hypot(a.x - px, a.y - py) < pad) return true;
  }
  return false;
}

// Follow flow field with 2-3 tile lookahead for smooth cornering
function flowGoalPoint(field, x, y) {
  const tx = clamp(Math.floor(x / FP), 0, W - 1);
  const ty = clamp(Math.floor(y / FP), 0, H - 1);
  const curIdx = ty * W + tx;
  const curD = field[curIdx];
  if (curD >= INF) return null;

  // Walk up to 3 greedy 4-connected steps down the gradient while keeping straight segment passable
  let bx = tx, by = ty, bd = curD;
  for (let step = 0; step < 3; step++) {
    let nx = bx, ny = by, nd = bd;
    const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
    for (let k = 0; k < 4; k++) {
      const cx = bx + dirs[k][0];
      const cy = by + dirs[k][1];
      if (cx < 0 || cy < 0 || cx >= W || cy >= H) continue;
      const cd = field[cy * W + cx];
      if (cd < nd) {
        nd = cd; nx = cx; ny = cy;
      }
    }
    if (nx === bx && ny === by) break;
    const candX = nx * FP + (FP >> 1);
    const candY = ny * FP + (FP >> 1);
    if (step === 0 || segmentPassable(x, y, candX, candY)) {
      bx = nx; by = ny; bd = nd;
    } else {
      break;
    }
  }
  return [bx * FP + (FP >> 1), by * FP + (FP >> 1)];
}

// Pick best steering heading with local obstacle & ally avoidance
function computeMoveOrder(u, spec, goalX, goalY, field, allies, wantReverse) {
  const order = {};
  let wx = goalX, wy = goalY;

  if (field && u.kind !== "drone") {
    const fg = flowGoalPoint(field, u.x, u.y);
    if (fg) { wx = fg[0]; wy = fg[1]; }
  }

  let want = angleTo(u.x, u.y, wx, wy);
  const st = stuckTicks.get(u.id) || 0;

  // Unstick recovery: reverse & turn decisively when wedged
  if (st >= 6) {
    const sgn = escapeSign.get(u.id) || 1;
    order.throttle = -FP;
    order.steer = sgn * FP;
    return order;
  }

  // Local safety check for ground units
  if (u.kind !== "drone") {
    const probe = FP * 1.15;
    const offsets = [0, 256, -256, 512, -512, 768, -768, 1024, -1024];
    for (let i = 0; i < offsets.length; i++) {
      const a = (want + offsets[i]) & (FULL - 1);
      const rad = (a / FULL) * TWO_PI;
      const px = u.x + Math.cos(rad) * probe;
      const py = u.y + Math.sin(rad) * probe;
      if (!isPointPassable(px, py)) continue;
      // Also avoid ramming stationary friendly units
      let allyBump = false;
      for (let j = 0; j < allies.length; j++) {
        const al = allies[j];
        if (!al.alive || al.id === u.id || al.kind === "drone") continue;
        if (dist(px, py, al.x, al.y) < FP * 1.1) { allyBump = true; break; }
      }
      if (!allyBump || i >= 5) { want = a; break; }
    }
  }

  const d = angDiff(u.heading, want);
  const turnRate = spec.turnRate || 64;
  order.steer = clamp(Math.round((d / turnRate) * FP), -FP, FP);

  if (wantReverse && Math.abs(d) > 1280) {
    const revDiff = angDiff((u.heading + HALF) & (FULL - 1), want);
    order.steer = clamp(Math.round((revDiff / turnRate) * FP), -FP, FP);
    order.throttle = -FP;
  } else if (Math.abs(d) > 768) {
    order.throttle = Math.round(FP * 0.15);
  } else if (Math.abs(d) > 384) {
    order.throttle = Math.round(FP * 0.65);
  } else {
    order.throttle = FP;
  }
  return order;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    // Combined-arms Season 3 squad:
    // 2x MBT (8 pts: 320 HP, heavy front armor, 45 dmg) + 1x APC (3 pts: 2x capture, antiAir) + 1x Scout? (13 > 12)
    // Budget 12 optimal combos:
    //   ["mbt", "apc", "apc", "scout"] -> 4+3+3+2 = 12 (2x double-capture APCs, strong anti-air, MBT anchor, scout vision)
    //   ["mbt", "mbt", "scout", "scout"] -> 4+4+2+2 = 12 (heavy armor punch + dual scout antiAir)
    // Detect map family directly from terrain counts (works in all S3 versions)
    let buildings = 0, bridges = 0;
    const terr = h.map && h.map.terrain ? h.map.terrain : [];
    for (let i = 0; i < terr.length; i++) {
      if (terr[i] === 8) buildings++;
      else if (terr[i] === 7) bridges++;
    }
    const isCity = buildings > 200;
    const isBridge = !isCity && bridges > 80;
    // Budget 12 combined-arms draft:
    // City/Bridge: MBT + 2x APC (4x capture power, 380 HP, 3 antiAir) + Scout
    // Nature: 2x MBT + 2x Scout (heavy open-field armor + dual scouts)
    const pref = (isCity || isBridge)
      ? ["mbt", "apc", "apc", "scout"]
      : ["mbt", "mbt", "scout", "scout"];
    const cost = pref.reduce((acc, k) => acc + (d.costs[k] ?? 99), 0);
    if (cost <= d.budget && pref.length >= d.min && pref.length <= d.max && pref.every(k => d.roster.includes(k))) {
      return pref;
    }
    return undefined;
  },

  hello(h) {
    rules = h.rules;
    map = h.map;
    side = h.side;
    W = map.width;
    H = map.height;
    N = W * H;

    centreOpensAt = (rules.hill && rules.hill.centreOpensAt) ? rules.hill.centreOpensAt : 0;
    forestStops = rules.forestStopsShellsAfter || 4;
    heightScale = (rules.heightScale || 3277) / FP;

    passable = new Uint8Array(N);
    tileCost = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      const spd = rules.terrainSpeed[map.terrain[i]] ?? 0;
      passable[i] = spd > 0 ? 1 : 0;
    }

    // Compute traversal costs with clearance penalty near walls/buildings/cliffs
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (!passable[i]) { tileCost[i] = 255; continue; }
        const spd = rules.terrainSpeed[map.terrain[i]] || 1;
        // Base cost: road (~1.6) -> 6, plain/bridge (1.0) -> 10, ford/forest (0.5-0.6) -> 17-20
        let c = Math.max(4, Math.round(10 / spd));
        let adjBlocked = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= H) { adjBlocked++; continue; }
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= W || !passable[ny * W + nx]) adjBlocked++;
          }
        }
        // Extra margin away from building/water/rock corners prevents hull snagging
        if (adjBlocked > 0) c += 6 + adjBlocked * 2;
        tileCost[i] = Math.min(250, c);
      }
    }

    hNode = new Int32Array(HEAP_CAP);
    hDist = new Int32Array(HEAP_CAP);

    const objs = h.objectives || [];
    objFields = new Array(objs.length);
    const cx = (W / 2) * FP, cy = (H / 2) * FP;
    centreIdx = -1;
    let bestCentreDist = FP * 14;
    for (let k = 0; k < objs.length; k++) {
      const ox = Math.floor(objs[k].x / FP);
      const oy = Math.floor(objs[k].y / FP);
      objFields[k] = buildFlowField(ox, oy);
      const dc = dist(objs[k].x, objs[k].y, cx, cy);
      if (dc < bestCentreDist) {
        bestCentreDist = dc;
        centreIdx = k;
      }
    }

    const sp = map.spawns[side];
    spawnField = buildFlowField(sp[0], sp[1]);

    stuckTicks = new Map();
    escapeSign = new Map();
    lastPos = new Map();
    lastSayTick = -999;
  },

  tick(o) {
    const units = [];
    const myUnits = o.units;
    const contacts = o.contacts || [];
    const objs = o.objectives || [];
    const incoming = o.incoming || [];
    const tick = o.tick;
    let sayMsg = null;

    // Update per-unit stuck detectors
    for (let i = 0; i < myUnits.length; i++) {
      const u = myUnits[i];
      if (!u.alive) continue;
      const prev = lastPos.get(u.id);
      const moved = prev ? dist(u.x, u.y, prev[0], prev[1]) : FP;
      lastPos.set(u.id, [u.x, u.y]);
      if (u.blocked || (o.canMove && u.speed === 0 && moved < FP * 0.01 && contacts.length === 0)) {
        const cur = (stuckTicks.get(u.id) || 0) + 1;
        stuckTicks.set(u.id, cur);
        if (cur === 6) {
          escapeSign.set(u.id, ((u.id + (tick >> 4)) & 1) ? 1 : -1);
        }
        if (cur > 16) stuckTicks.set(u.id, 0);
      } else {
        stuckTicks.set(u.id, 0);
      }
    }

    // Assign objectives smartly across living units (avoid clumping everyone on one point)
    const alive = myUnits.filter(u => u.alive);
    const assignedObj = new Map();
    const objLoad = new Int32Array(objs.length);

    // Order units: MBTs + APCs group on highest-value priority objective (Lanchester focus!),
    // while scouts cap unheld off-flanks and spot
    const rolePriority = { mbt: 0, apc: 1, engineer: 2, scout: 3, drone: 4, missile: 5, artillery: 6 };
    const sorted = alive.slice().sort((a, b) => (rolePriority[a.kind] ?? 9) - (rolePriority[b.kind] ?? 9));

    // Pick primary main-effort objective for heavy armor group
    let mainObjK = -1, bestMainSc = -1e9;
    const avgX = alive.length ? alive.reduce((s, u) => s + u.x, 0) / alive.length : (W / 2) * FP;
    const avgY = alive.length ? alive.reduce((s, u) => s + u.y, 0) / alive.length : (H / 2) * FP;
    for (let k = 0; k < objs.length; k++) {
      const ob = objs[k];
      const isCentre = (k === centreIdx);
      let effW = ob.weight;
      if (isCentre && tick < centreOpensAt - 140) effW = 0.2;
      else if (isCentre && tick >= centreOpensAt - 140) effW = ob.weight * 1.6;
      let holdMult = 1.0;
      if (ob.owner === side && ob.state === "held") {
        const enemyNear = contacts.some(c => dist(c.x, c.y, ob.x, ob.y) < FP * 24);
        holdMult = enemyNear ? 0.9 : 0.25;
      } else if (ob.state === "contested") holdMult = 1.5;
      else if (ob.owner !== null && ob.owner !== side) holdMult = 1.35;
      const d = dist(avgX, avgY, ob.x, ob.y) / FP;
      const sc = (effW * holdMult) / (8 + d * 0.5);
      if (sc > bestMainSc) { bestMainSc = sc; mainObjK = k; }
    }

    for (let i = 0; i < sorted.length; i++) {
      const u = sorted[i];
      const isHeavy = (u.kind === "mbt" || u.kind === "apc");
      let bestK = -1, bestScore = -1e9;
      for (let k = 0; k < objs.length; k++) {
        const ob = objs[k];
        const isCentre = (k === centreIdx);
        let effW = ob.weight;
        if (isCentre && tick < centreOpensAt - 140) effW = 0.2;
        else if (isCentre && tick >= centreOpensAt - 140) effW = ob.weight * 1.55;
        let holdMult = 1.0;
        if (ob.owner === side && ob.state === "held") {
          const enemyNear = contacts.some(c => dist(c.x, c.y, ob.x, ob.y) < FP * 24);
          holdMult = enemyNear ? 0.85 : (u.kind === "apc" ? 0.75 : 0.18);
        } else if (ob.state === "contested") holdMult = 1.5;
        else if (ob.owner !== null && ob.owner !== side) holdMult = 1.35;

        const tx = clamp(Math.floor(u.x / FP), 0, W - 1);
        const ty = clamp(Math.floor(u.y / FP), 0, H - 1);
        const fDist = objFields[k] ? objFields[k][ty * W + tx] : INF;
        const dEst = fDist < INF ? (fDist / 10) : (dist(u.x, u.y, ob.x, ob.y) / FP);

        // Heavies concentrate on mainObjK (2v1 / 3v1 focus fire); scouts spread to cap off-flanks
        let groupFactor = 1.0;
        if (isHeavy && k === mainObjK && objLoad[k] < 3) groupFactor = 1.65;
        else if (!isHeavy) groupFactor = 1 / (1 + objLoad[k] * 1.5);
        else groupFactor = 1 / (1 + objLoad[k] * 0.65);

        const sc = (effW * holdMult * groupFactor) / (4 + dEst);
        if (sc > bestScore) { bestScore = sc; bestK = k; }
      }
      if (bestK >= 0) {
        assignedObj.set(u.id, bestK);
        objLoad[bestK]++;
      }
    }

    // Shared squad priority target for focus fire
    let squadFocusId = -1, squadFocusScore = -1e9;
    for (let j = 0; j < contacts.length; j++) {
      const c = contacts[j];
      if (c.kind === "drone") continue;
      let val = c.kind === "apc" ? 18 : (c.kind === "mbt" ? 16 : (c.kind === "artillery" || c.kind === "missile" ? 20 : 12));
      const sc = val * (1.8 - c.hpFrac / FP) / (4 + dist(avgX, avgY, c.x, c.y) / FP);
      if (sc > squadFocusScore) { squadFocusScore = sc; squadFocusId = c.id; }
    }

    // Focus-fire coordination: pick one shared high-value priority contact if reachable
    for (let i = 0; i < myUnits.length; i++) {
      const u = myUnits[i];
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const canAntiAir = spec.gun && spec.gun.antiAir !== false && u.kind !== "mbt";
      const hasAmmo = (u.ammo === undefined || u.ammo < 0 || u.ammo > 0);

      // 1. Score best target for this unit
      let target = null, bestTargetScore = -1e9, targetDist = Infinity, targetClean = false;
      for (let j = 0; j < contacts.length; j++) {
        const c = contacts[j];
        const isAir = (c.kind === "drone");
        if (isAir && !canAntiAir) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        // Engine sensing is exact LOS over buildings/ruins/ridges; check forest depth if directly seen
        const directSeen = c.seenBy && c.seenBy.includes(u.id);
        const clean = directSeen ? true : hasCleanLOF(u, c.x, c.y, isAir);
        const inRange = spec.gun && spec.gun.maxRange ? (d <= spec.gun.maxRange * 1.12) : false;

        // Threat & kill-finishing heuristic + squad focus-fire bonus
        let val = 10;
        if (c.kind === "apc") val = 17;
        else if (c.kind === "mbt") val = 15;
        else if (c.kind === "artillery" || c.kind === "missile") val = 19;
        else if (c.kind === "drone") val = canAntiAir ? 22 : 0;
        else if (c.kind === "scout") val = 12;

        const hpFactor = 1.7 - (c.hpFrac / FP);
        let sc = (val * hpFactor) / (2 + d / FP);
        if (c.id === squadFocusId) sc *= 1.45;
        if (inRange) sc *= 2.2;
        if (clean) sc *= 1.9;
        if (sc > bestTargetScore) {
          bestTargetScore = sc;
          target = c;
          targetDist = d;
          targetClean = clean;
        }
      }

      // 2. Check incoming artillery dodge
      let dodgeGoal = null;
      for (let j = 0; j < incoming.length; j++) {
        const inc = incoming[j];
        const di = dist(u.x, u.y, inc.x, inc.y);
        if (di < FP * 4.2) {
          const awayA = angleTo(inc.x, inc.y, u.x, u.y);
          const rad = (awayA / FULL) * TWO_PI;
          dodgeGoal = [u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6];
          break;
        }
      }

      // 3. Movement logic
      const k = assignedObj.get(u.id);
      const ob = (k !== undefined && k >= 0) ? objs[k] : null;
      if (o.canMove) {
        const distToObj = ob ? dist(u.x, u.y, ob.x, ob.y) : Infinity;
        const insideObj = ob ? (distToObj < ob.radius * 0.78) : false;

        if (dodgeGoal) {
          const mv = computeMoveOrder(u, spec, dodgeGoal[0], dodgeGoal[1], null, myUnits, false);
          order.throttle = mv.throttle;
          order.steer = mv.steer;
        } else if (u.ammo === 0 && u.kind === "mbt") {
          // Out of MBT shells: return to spawn to resupply
          const sp = map.spawns[side];
          const spX = sp[0] * FP + (FP >> 1), spY = sp[1] * FP + (FP >> 1);
          if (dist(u.x, u.y, spX, spY) < FP * 2.2) {
            order.throttle = 0; order.steer = 0;
          } else {
            const mv = computeMoveOrder(u, spec, spX, spY, spawnField, myUnits, false);
            order.throttle = mv.throttle; order.steer = mv.steer;
          }
        } else if (target && targetClean && hasAmmo && spec.gun.mode === "direct" && targetDist <= spec.gun.maxRange * 0.96) {
          // Season 3 halt-to-fire precision: stop when reload is almost ready for 0° dispersion!
          const readySoon = (u.reload <= 5);
          if (readySoon) {
            order.throttle = 0;
            order.steer = 0;
          } else if (u.kind === "mbt") {
            // Angle heavy front armor (20 vs 10 side) toward enemy while reloading
            const toEnemy = angleTo(u.x, u.y, target.x, target.y);
            const diff = angDiff(u.heading, toEnemy);
            order.throttle = 0;
            order.steer = Math.abs(diff) > 120 ? clamp(Math.round((diff / spec.turnRate) * FP), -FP, FP) : 0;
          } else if (!insideObj && ob) {
            // APC/Scout keep closing onto objective between shots
            const mv = computeMoveOrder(u, spec, ob.x, ob.y, objFields[k], myUnits, false);
            order.throttle = mv.throttle; order.steer = mv.steer;
          } else {
            // Hold objective with front angled
            const toEnemy = angleTo(u.x, u.y, target.x, target.y);
            const diff = angDiff(u.heading, toEnemy);
            order.throttle = 0;
            order.steer = Math.abs(diff) > 180 ? clamp(Math.round((diff / spec.turnRate) * FP), -FP, FP) : 0;
          }
        } else if (ob) {
          if (insideObj && ob.owner === side && ob.state === "held" && !target) {
            // Park inside held point and orient towards map center
            const toMid = angleTo(u.x, u.y, (W / 2) * FP, (H / 2) * FP);
            const diff = angDiff(u.heading, toMid);
            order.throttle = 0;
            order.steer = Math.abs(diff) > 200 ? clamp(Math.round((diff / spec.turnRate) * FP), -FP, FP) : 0;
          } else if (target && !targetClean && targetDist < spec.gun.maxRange * 0.9 && !insideObj && u.kind === "mbt") {
            // Push along flow field toward objective to clear building/ridge LOS
            const mv = computeMoveOrder(u, spec, ob.x, ob.y, objFields[k], myUnits, false);
            order.throttle = mv.throttle; order.steer = mv.steer;
          } else {
            const mv = computeMoveOrder(u, spec, ob.x, ob.y, objFields[k], myUnits, false);
            order.throttle = mv.throttle; order.steer = mv.steer;
          }
        }
      }

      // 4. Weapons & Target Leading
      if (target && hasAmmo) {
        let aimX = target.x, aimY = target.y;
        if (spec.gun && spec.gun.mode === "direct" && spec.gun.shellSpeed && target.speed > 0) {
          const tTicks = Math.min(12, targetDist / spec.gun.shellSpeed);
          const hRad = (target.heading / FULL) * TWO_PI;
          aimX = Math.round(target.x + Math.cos(hRad) * target.speed * tTicks);
          aimY = Math.round(target.y + Math.sin(hRad) * target.speed * tTicks);
        }

        if (spec.gun.mode === "none") {
          if (spec.secondary && u.reload2 === 0 && targetDist <= spec.secondary.maxRange) {
            order.fire = true;
          }
        } else if (spec.gun.mode === "direct") {
          order.aimAt = [aimX, aimY];
          const aimAng = angleTo(u.x, u.y, aimX, aimY);
          const tol = spec.gun.aimTolerance || 80;
          const aimed = Math.abs(angDiff(u.turret, aimAng)) <= tol;
          const maxR = spec.gun.maxRange * 1.02;
          const ffBlocked = friendlyInLine(u, aimX, aimY, myUnits);
          if (u.reload === 0 && aimed && targetDist <= maxR && targetClean && !ffBlocked) {
            order.fire = true;
          }
        } else if (spec.gun.mode === "indirect") {
          if (u.reload === 0 && targetDist >= spec.gun.minRange && targetDist <= spec.gun.maxRange) {
            // Avoid artillery splash onto own units
            const nearAlly = myUnits.some(a => a.alive && dist(a.x, a.y, aimX, aimY) < FP * 3.5);
            if (!nearAlly) order.fire = [aimX, aimY];
          }
        }
      } else if (spec.gun && spec.gun.mode === "direct" && ob) {
        // Pre-aim turret toward objective / likely enemy approach
        order.aimAt = [Math.round(ob.x), Math.round(ob.y)];
      }

      units.push(order);
    }

    if (tick === 40 && tick - lastSayTick >= 20) {
      sayMsg = `HUNTER-01 S3 ${map.family || "nature"} flow-field combined arms online`;
      lastSayTick = tick;
    } else if (tick === centreOpensAt && centreOpensAt > 0 && tick - lastSayTick >= 20) {
      sayMsg = "Centre unlocked: committing APC+MBT task force";
      lastSayTick = tick;
    }

    return sayMsg ? { units, say: sayMsg } : { units };
  },
};
