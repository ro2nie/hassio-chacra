/*
 * Water dashboard for Home Assistant (custom card, no build step, no dependencies).
 *
 * The level only arrives in whole centimetres every 10 seconds while the pump runs and
 * every "reading interval" minutes when it does not. So "Using" is litres per reading interval (L/10min, L/20min...)
 * and "Filling" is litres per minute, worked out from the 10 second readings of the last few minutes.
 *
 * Litres used and filled come from the same readings for the last two days, which is all Home Assistant keeps of them.
 * Before that they come from the hourly statistics of sensor.litres_today, which are kept for good (see rebuildLevels).
 */

const E = {
  distance: 'sensor.water_distance_top',
  pump: 'sensor.water_pump_status',
  well: 'sensor.water_well_status',
  countdown: 'sensor.water_well_recovery_countdown',
  recoverTime: 'input_select.water_well_recover_time',
  intent: 'switch.water_tank_intent',
  tankOnline: 'binary_sensor.water_tank_availability',
  pumpOnline: 'binary_sensor.water_pump_availability',
  start: 'input_select.water_tank_level_lower_limit_percentage',
  stop: 'input_select.water_tank_level_upper_limit_percentage',
  interval: 'input_select.water_tank_level_sensor_interval_not_pumping',
  holiday: 'input_boolean.holiday_mode',
  frost: 'sensor.water_pump_temperature_bellow_frost_prevention_cutoff',
  frostLimit: 'input_select.frost_prevention_cutoff_temperature',
  height: 'input_text.water_tank_height',
  margin: 'input_text.water_tank_sensor_error_adjustment',
  cylinder: 'input_text.water_tank_cylinder_height',
  radius: 'input_text.water_tank_cylinder_radius',
  angle: 'input_text.water_tank_cone_angle',
  percentage: 'sensor.water_percentage',
  volume: 'sensor.water_volume',
};
const WATCHED = Object.values(E);
const METER = 'sensor.litres_today';
// Air temperature at the two boards. They report every 5 seconds, so they are drawn on their own, not with the rest.
const TEMPS = [
  { e: 'sensor.water_well_temperature', online: E.pumpOnline, at: '#wellTemp', before: ' · ', name: 'Well' },
  { e: 'sensor.water_tank_temperature', online: E.tankOnline, at: '#tankTemp', before: '', name: 'Tank' },
];
const MIN = 60;
// Temperature graphs: how far back each range goes, and the averages it is drawn from. seconds is the length of one.
const SPANS = {
  Day: { days: 1, period: '5minute', seconds: 5 * MIN },
  Week: { days: 7, period: 'hour', seconds: 3600 },
  Month: { days: 30, period: 'hour', seconds: 3600 },
  Year: { days: 365, period: 'day', seconds: 86400 },
};
// Home Assistant has kept temperature averages since this moment (see customize in configuration.yaml). For the two
// days after it, the graphs also use the detailed readings from before, which are large and are gone after that.
const KEPT_SINCE = Date.UTC(2026, 11, 24, 17) / 1000;

const CONTROLS = [
  { e: E.intent, label: 'Refill the tank' },
  { e: E.start, label: 'Refill below', unit: '%' },
  { e: E.stop, label: 'Stop filling at', unit: '%' },
  { e: E.recoverTime, label: 'Recovery time', unit: ' min' },
  { e: E.interval, label: 'Reading interval', unit: ' min' },
  { e: E.holiday, label: 'Holiday mode' },
  { e: E.frostLimit, label: 'Frost limit', unit: ' °C' },
];

/* ---------- Tank geometry and flow (pure functions) ---------- */

export function radiusAt(g, h) {
  return h <= g.cylinder ? g.radius : Math.max(0, g.radius - (h - g.cylinder) / Math.tan((g.angle * Math.PI) / 180));
}

// Litres for a water height in cm: a cylinder with a truncated cone on top.
export function litres(g, h) {
  const level = Math.max(0, Math.min(h, g.full));
  const R = g.radius;
  let cm3 = Math.PI * R * R * Math.min(level, g.cylinder);
  if (level > g.cylinder) {
    const r = radiusAt(g, level);
    cm3 += (Math.PI / 3) * (level - g.cylinder) * (R * R + R * r + r * r);
  }
  return cm3 / 1000;
}

// levels: [{t: seconds, v: water height in cm}], pumps: [{t, v: 'ON' | 'OFF' | ...}], both oldest first.
// Returns {mode: 'filling' | 'using' | 'idle' | 'unknown', up, down, stalled}. up is litres per minute, down is litres
// per reading interval. null = measuring.
export function computeFlow(g, levels, pumps, now, intervalMin = 10) {
  const none = { mode: 'unknown', up: null, down: null };
  if (!levels.length) return none;
  const known = pumps.filter((p) => p.v === 'ON' || p.v === 'OFF');
  const lastPump = pumps[pumps.length - 1];
  const pumpKnown = lastPump && (lastPump.v === 'ON' || lastPump.v === 'OFF');

  let filling = pumpKnown && lastPump.v === 'ON';
  let since = -Infinity;
  if (pumpKnown) {
    // Start of the current ON or OFF run, looking through any "unknown" in between.
    for (let i = known.length - 1; i >= 0 && known[i].v === lastPump.v; i--) since = known[i].t;
  } else {
    // Without a pump status, a clear rise in the last five minutes still means the tank is filling.
    const recent = levels.filter((p) => p.t > now - 5 * MIN);
    if (recent.length > 2 && recent[recent.length - 1].v - Math.min(...recent.map((p) => p.v)) >= 3) {
      filling = true;
      since = now - 5 * MIN;
    }
  }

  if (filling) {
    const rises = [];
    let top = -Infinity;
    for (const p of levels) {
      if (p.t < since) { top = p.v; continue; }
      if (p.v > top) { top = p.v; rises.push(p); }
    }
    const lastRise = rises.length ? rises[rises.length - 1].t : since;
    if (now - lastRise > 5 * MIN) return { mode: 'filling', up: 0, down: 0, stalled: true };
    const recent = rises.filter((p) => p.t >= now - 4 * MIN);
    if (recent.length < 2) return { mode: 'filling', up: null, down: 0 };
    const a = recent[0];
    const b = recent[recent.length - 1];
    const end = now - b.t > 90 ? now : b.t;
    return { mode: 'filling', up: (litres(g, b.v) - litres(g, a.v)) / ((end - a.t) / MIN), down: 0 };
  }

  // Not filling: water can only leave, so follow the lowest level seen. That removes the sensor's 1 cm flicker.
  const env = [];
  let low = null;
  for (const p of levels) {
    if (p.t < since) { low = p.v; env.length = 0; env.push({ t: since, v: low }); continue; }
    if (low === null || p.v < low || p.v >= low + 3) { low = p.v; env.push({ t: p.t, v: low }); }
  }
  if (!env.length) return none;
  // Litres used in the last reading interval: the newest drop, plus any other drop in the same interval.
  const last = env[env.length - 1];
  const seconds = intervalMin * MIN;
  if (now - last.t > seconds + 20) return { mode: 'idle', up: 0, down: 0 };
  let before = env[0];
  for (const p of env) if (p.t <= last.t - seconds + 20) before = p;
  const down = Math.max(0, litres(g, before.v) - litres(g, last.v));
  return { mode: down > 0 ? 'using' : 'idle', up: 0, down };
}

// What sensor.water_volume shows for a height in cm, including its cone formula. sensor.litres_today adds up its changes.
export function sensorVolume(g, h) {
  const R = g.radius;
  let cm3 = Math.PI * R * R * Math.min(h, g.cylinder);
  if (h > g.cylinder) {
    const r = R - (h - g.cylinder) / Math.tan((g.angle * Math.PI) / 180);
    cm3 += (Math.PI / 3) * (R * R + R + r + r * r) * (h - g.cylinder);
  }
  return Math.round(cm3 / 10) / 100;
}

// Rebuilds hourly water heights from the hourly statistics of sensor.litres_today, which are kept for good.
// sums: [{t: end of the hour, v: running sum}], oldest first. h: the known height at the last one. Returns [{t, v}].
// Every volume belongs to a whole centimetre, so a change says which heights are possible. After a Home Assistant
// restart the volume sensor starts at a brim-full tank and drops to the real level, which the meter counts as use.
// So this walks back through the hours and keeps the most plausible path for every height.
export function rebuildLevels(g, sums, h) {
  if (!sums.length) return [];
  const max = Math.min(Math.round(g.height), Math.ceil(g.full) + 1);
  const vol = Array.from({ length: max + 1 }, (_, i) => sensorVolume(g, i));
  const brim = sensorVolume(g, g.height);
  const nearest = (v) => {
    let lo = 0;
    let hi = max;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (vol[mid] <= v) lo = mid; else hi = mid; }
    return v - vol[lo] < vol[hi] - v ? lo : hi;
  };
  let cost = vol.map((_, i) => Math.abs(i - h));
  const back = [];
  for (let k = sums.length - 1; k > 0; k--) {
    const change = sums[k].v - sums[k - 1].v;
    const next = new Array(max + 1).fill(Infinity);
    const from = new Array(max + 1).fill(0);
    const offer = (i, c, j) => { if (c < next[i]) { next[i] = c; from[i] = j; } };
    for (let j = 0; j <= max; j++) {
      if (cost[j] === Infinity) continue;
      const before = vol[j] - change;
      const i = nearest(before);
      const miss = Math.abs(vol[i] - before);
      offer(i, cost[j] + (miss < 0.08 ? 0 : 4 + miss / 5), j);
      if (change > vol[max] - brim) continue;
      // A restart. The level may also have changed unseen while Home Assistant was off.
      const same = nearest(before - brim + vol[j]);
      for (let n = 0; n <= max; n++) offer(n, cost[j] + 4 + Math.abs(n - same) / 10, j);
    }
    back.push(from);
    cost = next;
  }
  let i = cost.indexOf(Math.min(...cost));
  const out = [{ t: sums[0].t, v: i }];
  for (let k = 1; k < sums.length; k++) { i = back[sums.length - 1 - k][i]; out.push({ t: sums[k].t, v: i }); }
  return out;
}

// Splits a level history into water used and water filled: [{t, used, filled}] in litres. The level flickers by a
// centimetre or two, so it only counts as turned around after 3 cm.
export function waterMoves(g, levels) {
  if (levels.length < 2) return [];
  const turns = [0];
  let dir = 0;
  let ext = 0;
  for (let i = 1; i < levels.length; i++) {
    const d = levels[i].v - levels[ext].v;
    if (dir === 0) { if (Math.abs(d) >= 3) { dir = Math.sign(d); ext = i; } } else if (d * dir > 0) ext = i;
    else if (-d * dir >= 3) { turns.push(ext); dir = -dir; ext = i; }
  }
  turns.push(ext);
  if (ext < levels.length - 1) turns.push(levels.length - 1);
  const moves = [];
  for (let k = 1; k < turns.length; k++) {
    let at = levels[turns[k - 1]].v;
    const up = levels[turns[k]].v > at;
    if (k === turns.length - 1 && turns[k] !== ext && up) break; // the newest rise is still too small to be a refill
    for (let i = turns[k - 1] + 1; i <= turns[k]; i++) {
      const { t, v } = levels[i];
      if (up ? v <= at : v >= at) continue;
      const amount = Math.abs(litres(g, v) - litres(g, at));
      moves.push({ t, used: up ? 0 : amount, filled: up ? amount : 0 });
      at = v;
    }
  }
  return moves;
}

// Level history as line segments of {t, v}. Home Assistant only records changes, so a value holds until one reading
// interval before the next one. A gap of more than 45 minutes without data breaks the line.
export function levelSegments(points, from, now, intervalMin = 10) {
  const segments = [];
  let seg = null;
  let lostAt = null;
  for (const p of points) {
    const v = p.v;
    if (v === null) { if (seg && lostAt === null) lostAt = p.t; continue; }
    if (seg && lostAt !== null && p.t - lostAt > 45 * MIN) { seg.push({ t: lostAt, v: seg[seg.length - 1].v }); seg = null; }
    lostAt = null;
    if (!seg) { seg = []; segments.push(seg); }
    const last = seg[seg.length - 1];
    if (last && p.t - last.t > intervalMin * MIN) seg.push({ t: p.t - intervalMin * MIN, v: last.v });
    seg.push({ t: p.t, v });
  }
  if (seg) seg.push({ t: lostAt !== null && now - lostAt > 45 * MIN ? lostAt : now, v: seg[seg.length - 1].v });
  // Cut everything at the left edge of the graph.
  return segments.map((g) => {
    const i = g.findIndex((p) => p.t >= from);
    if (i <= 0) return i === 0 ? g : [];
    const [a, b] = [g[i - 1], g[i]];
    return [{ t: from, v: a.v + ((b.v - a.v) * (from - a.t)) / (b.t - a.t || 1) }, ...g.slice(i)];
  }).filter((g) => g.length > 1);
}

// Averages readings [{t, v}] into slots of the given length: [{t: middle of the slot, v}], oldest first.
export function averages(points, seconds) {
  const out = [];
  let slot = null;
  let sum = 0;
  let n = 0;
  const close = () => { if (n) out.push({ t: (slot + 0.5) * seconds, v: sum / n }); };
  for (const p of points) {
    const k = Math.floor(p.t / seconds);
    if (k !== slot) { close(); slot = k; sum = 0; n = 0; }
    sum += p.v;
    n++;
  }
  close();
  return out;
}

export function duration(min) {
  const m = Math.max(0, Math.round(min));
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}

const fmt = (n) => Math.round(n).toLocaleString('en-US');
const fmtTotal = (n) => (n === null ? '–' : `${fmt(n < 1000 ? n : Math.round(n / 10) * 10)} L`);
const fmtRate = (n) => (n === null ? '–' : n === 0 ? '0' : n < 10 ? n.toFixed(1) : String(Math.round(n)));

/* ---------- Drawing ---------- */

const CX = 210;
const TOP = 56;
const TILT = 0.15; // how much of each circle is visible
const wave = (y, amp, len) => {
  let d = `M${-len * 2} ${y}`;
  for (let x = -len * 2; x < 420 + len * 2; x += len) d += `q${len / 4} ${-amp} ${len / 2} 0t${len / 2} 0`;
  return `${d}V460H${-len * 2}Z`;
};

const STYLE = `
:host{display:block;--blue:#0a84d6;--green:#1f9d61;--amber:#b86e00;--red:#d03b3b;
  --w-top:#8fdcff;--w-a:#3fb4f2;--w-b:#0b64b8;--glass:rgba(40,80,120,.10);--rim:rgba(40,80,120,.34);--shine:rgba(255,255,255,.55);
  --pipe:#c3ced8;--line:var(--divider-color,rgba(0,0,0,.12));
  --txt:var(--primary-text-color,#141414);--sub:var(--secondary-text-color,#5e6a75);--card:var(--ha-card-background,var(--card-background-color,#fff));}
:host([dark]){--blue:#4cc2ff;--green:#4fd08d;--amber:#ffb547;--red:#ff7b72;
  --w-top:#7fd8ff;--w-a:#2196e0;--w-b:#083f86;--glass:rgba(150,200,255,.07);--rim:rgba(170,210,255,.34);--shine:rgba(255,255,255,.16);--pipe:#3b4854;}
*{box-sizing:border-box}
.root{container-type:size;height:var(--h,calc(100dvh - 56px));width:100%;display:flex;flex-direction:column;justify-content:center;padding-bottom:env(safe-area-inset-bottom,0px);margin-bottom:var(--below,0px);color:var(--txt);
  font-family:var(--ha-font-family-body,var(--paper-font-body1_-_font-family,Roboto,system-ui,sans-serif));-webkit-font-smoothing:antialiased}
.root.below{justify-content:flex-start}
.grid{width:100%;height:var(--gh,100%);flex:none;max-width:1240px;margin:0 auto;display:grid;gap:clamp(6px,1.6cqh,14px);padding:clamp(6px,1.6cqh,16px) clamp(10px,2cqw,24px);
  grid-template:"tank head" minmax(min-content,1fr) "tank flow" auto "tank stat" auto "tank ctl" auto / minmax(0,.72fr) minmax(0,1fr)}
.head{grid-area:head;min-width:0;align-self:center}
.head h1{margin:0;font-size:clamp(18px,min(4.4cqh,3cqw),34px);line-height:1.15;font-weight:500;letter-spacing:-.02em;text-wrap:balance}
.head p{margin:.15em 0 0;color:var(--sub);font-size:clamp(13px,2.1cqh,17px);line-height:1.3}
.head[data-tone=warn] h1{color:var(--amber)}.head[data-tone=bad] h1{color:var(--red)}
button{font:inherit;color:inherit;text-align:left;border:0;background:none;padding:0;margin:0;cursor:pointer;-webkit-tap-highlight-color:transparent}
button:focus-visible{outline:2px solid var(--blue);outline-offset:3px}
.tank{grid-area:tank;min-width:0;min-height:0;position:relative;display:block;border-radius:24px}
.tank svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.flow{grid-area:flow;display:grid;grid-template-columns:1fr 1fr;gap:inherit;min-height:0}
.box{background:var(--card);border-radius:clamp(14px,2.4cqh,20px);border:1px solid var(--line);min-width:0;min-height:0}
.rate{display:flex;flex-direction:column;gap:clamp(5px,1.2cqh,10px);padding:clamp(7px,1.3cqh,13px) clamp(10px,1.4cqw,18px);overflow:hidden;transition:border-color .5s}
.now{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.sums{display:flex;justify-content:space-between;gap:6px;padding-top:clamp(5px,1.1cqh,9px);border-top:1px solid var(--line);white-space:nowrap}
.sums span{display:block;color:var(--sub);font-size:clamp(11px,min(1.7cqh,3cqw),14px);line-height:1.25}
.sums strong{display:block;font-weight:500;font-size:clamp(12px,min(2.2cqh,3.4cqw),18px);line-height:1.25;font-variant-numeric:tabular-nums}
.rate .top{display:flex;align-items:center;gap:9px;font-size:clamp(14px,2.1cqh,17px);font-weight:500;color:var(--sub)}
.arrow{width:clamp(22px,3.6cqh,30px);height:clamp(22px,3.6cqh,30px);flex:none;border-radius:50%;display:grid;place-items:center;overflow:hidden;
  color:var(--sub);background:color-mix(in srgb,var(--sub) 13%,transparent);transition:background .5s,color .5s}
.arrow svg{width:56%;height:56%}
.num{font-size:clamp(26px,min(5.6cqh,3.6cqw),46px);line-height:1;font-weight:300;letter-spacing:-.045em;font-variant-numeric:tabular-nums;color:var(--sub);transition:color .5s}
.amount{display:flex;align-items:baseline;gap:.5em}
.unit{font-size:clamp(13px,2.2cqh,18px);color:var(--sub);white-space:nowrap}
.unit b{font-weight:500;color:var(--txt)}
.rate.on .num{color:var(--txt)}
.rate.on{border-color:color-mix(in srgb,var(--c) 50%,transparent)}
.rate.on .arrow{color:var(--card);background:var(--c)}
.up{--c:var(--blue)}.down{--c:var(--amber)}
.rate.on.up .arrow svg{animation:up 1.5s cubic-bezier(.5,0,.3,1) infinite}
.rate.on.down .arrow svg{animation:down 1.5s cubic-bezier(.5,0,.3,1) infinite}
.stat{grid-area:stat;overflow:hidden;display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
.stat button{padding:clamp(6px,1.4cqh,12px) clamp(10px,1.3cqw,16px);min-width:0;display:flex;flex-direction:column;justify-content:flex-start}
.stat button+button{border-left:1px solid var(--line)}
.stat button:focus-visible{outline-offset:-4px}
.stat span{display:block;color:var(--sub);font-size:clamp(12px,1.8cqh,14px)}
.stat span b{font-weight:500;color:var(--txt);white-space:nowrap}
.stat strong{display:flex;align-items:center;gap:.5em;margin-top:.1em;font-weight:500;font-size:clamp(14.5px,2.4cqh,19px);line-height:1.2}
.stat span u{text-decoration:none}.short{display:none}
.stat i{width:.5em;height:.5em;border-radius:50%;flex:none;background:var(--sub)}
[data-s=ok] i{background:var(--green)}[data-s=run] i{background:var(--blue);animation:pulse 1.6s ease-in-out infinite}
[data-s=warn] i{background:var(--amber)}[data-s=bad] i{background:var(--red)}
.bar{height:4px;border-radius:2px;margin-top:.35em;background:color-mix(in srgb,var(--sub) 20%,transparent);overflow:hidden}
.bar u{display:block;height:100%;border-radius:2px;background:var(--amber);transition:width 1s}
[data-s=ok] .bar u{background:var(--green)}

.ctl{grid-area:ctl;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:1px;background:var(--line);overflow:hidden}
.row{position:relative;display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0;min-height:clamp(44px,7.4cqh,58px);padding:4px 12px;background:var(--card)}
.row:first-child{grid-column:span 2}
.row label{font-size:14px;line-height:1.2;min-width:0}
.row.sel{align-items:flex-start}
.row.sel label{position:relative;z-index:1;pointer-events:none;font-size:12px;line-height:1.35;color:var(--sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.row label.err{color:var(--red)!important}
.pick{position:absolute;inset:0}
.pick::after{content:'';position:absolute;right:15px;bottom:14px;width:6px;height:6px;border:solid var(--sub);border-width:0 2px 2px 0;transform:rotate(45deg);pointer-events:none}
select{appearance:none;-webkit-appearance:none;width:100%;height:100%;margin:0;border:0;border-radius:0;background:none;font:inherit;font-size:16px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--txt);padding:18px 28px 0 12px;cursor:pointer}
option{color:var(--txt);background:var(--card)}
.sw{flex:none;width:46px;height:44px;margin:-4px 0;display:grid;place-items:center}
.sw::before{content:'';grid-area:1/1;width:44px;height:26px;border-radius:13px;background:color-mix(in srgb,var(--sub) 38%,transparent);transition:background .25s}
.sw::after{content:'';grid-area:1/1;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transform:translateX(-9px);transition:transform .25s}
.sw[aria-checked=true]::before{background:var(--blue)}.sw[aria-checked=true]::after{transform:translateX(9px)}
select:focus-visible,.sw:focus-visible{outline:2px solid var(--blue);outline-offset:-3px}
.busy{opacity:.55}:disabled{opacity:.4;cursor:default}

.hist{flex:none;width:100%;height:calc(var(--ch,130px)*var(--rows,2));display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-auto-rows:minmax(0,1fr);gap:clamp(6px,1.6cqh,14px);max-width:1240px;margin:0 auto;padding:0 clamp(10px,2cqw,24px) clamp(8px,1.4cqh,14px)}
.hist .box{min-height:0;display:flex;flex-direction:column;padding:8px 14px 6px}
.hbar{display:flex;align-items:center;gap:12px;font-size:13px;color:var(--sub);white-space:nowrap}
.hbar .name{font-size:14px;font-weight:500}
.hbar .read{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
.hbar .read b{font-weight:500;color:var(--txt)}
.seg{display:flex;border-radius:14px;background:color-mix(in srgb,var(--sub) 14%,transparent)}
.seg button{position:relative;height:24px;padding:0 11px;border-radius:12px;font-size:12.5px;font-weight:500;color:var(--sub);transition:background .2s,color .2s}
.seg button::after{content:'';position:absolute;inset:-10px 0}
.seg button[aria-pressed=true]{background:var(--card);color:var(--txt);box-shadow:0 0 0 1px var(--line)}
.plot{flex:1;min-height:0;position:relative;touch-action:pan-y;cursor:crosshair;border-radius:8px}
.plot:focus-visible{outline:2px solid var(--blue)}
.plot svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.gl{stroke:var(--line);stroke-width:1}
.ax{font-size:11px;fill:var(--sub);font-variant-numeric:tabular-nums}
.ln{fill:none;stroke:var(--blue);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.new .ln{stroke-dasharray:1;animation:draw 1.4s cubic-bezier(.4,0,.2,1)}
.new .ar{animation:fade 1.6s ease-in}
.dot{fill:var(--blue);stroke:var(--card);stroke-width:2}
.tmp .ln{stroke:var(--green)}.tmp .dot{fill:var(--green)}.narrow .name span{display:none}.narrow .seg button{padding:0 6px}
.cross{stroke:var(--sub);stroke-width:1}
.none{font-size:13px;fill:var(--sub);text-anchor:middle}
.br{fill:var(--amber)}.br.part{fill-opacity:.35;stroke:var(--amber);stroke-dasharray:3 3}
.pick1 .br{opacity:.4}.pick1 .br.at{opacity:1}
.new .br{transform-box:fill-box;transform-origin:bottom;animation:grow .7s cubic-bezier(.2,.7,.2,1) backwards}
@keyframes grow{from{transform:scaleY(0)}}
@keyframes draw{from{stroke-dashoffset:1}to{stroke-dashoffset:0}}
@keyframes fade{from{opacity:0}}

.pct{font-size:82px;font-weight:300;letter-spacing:-.045em;text-anchor:middle}
.pct tspan{font-size:40px;letter-spacing:0}
.lit{font-size:21px;font-weight:500;text-anchor:middle}
.dry text{fill:var(--txt);paint-order:stroke;stroke:var(--primary-background-color,#fff);stroke-width:7px;stroke-linejoin:round;stroke-opacity:.45}.wet text{fill:#fff}
#tankTemp{fill:var(--txt)}
.tick{stroke:var(--sub);stroke-width:1.5}
.lbl{font-size:var(--lbl,14px);fill:var(--sub)}
.pipe{stroke:var(--pipe);fill:none;stroke-linejoin:round}
.run{stroke:var(--w-a);fill:none;stroke-linejoin:round}
.dash{stroke:var(--w-top);fill:none;stroke-linejoin:round;stroke-dasharray:14 22}
.wv{animation:drift 9s linear infinite}.wv.b{animation-duration:14s;animation-direction:reverse}
.fx{opacity:0;transition:opacity .8s;visibility:hidden}
.filling .fx.in,.using .fx.out{opacity:1;visibility:visible}
.filling .dash,.using .dash{animation:dash .8s linear infinite}
.filling .wv{animation-duration:4s}.filling .wv.b{animation-duration:6s}
.rip{transform-box:fill-box;transform-origin:center;animation:rip 2.1s ease-out infinite}
.bub{animation:bub 2.2s ease-in infinite}
.sink{animation:sink 2.8s linear infinite}
.drop{animation:drop 1.1s ease-in infinite}
.stale .water{filter:saturate(.35);opacity:.75}
@keyframes up{0%{transform:translateY(115%)}45%,65%{transform:none}100%{transform:translateY(-115%)}}
@keyframes down{0%{transform:translateY(-115%)}45%,65%{transform:none}100%{transform:translateY(115%)}}
@keyframes pulse{50%{opacity:.3}}
@keyframes drift{to{transform:translateX(140px)}}
@keyframes dash{to{stroke-dashoffset:-36}}
@keyframes rip{0%{transform:scale(.12);opacity:.9}100%{transform:scale(1);opacity:0}}
@keyframes bub{0%{transform:translateY(74px);opacity:0}25%{opacity:.8}100%{transform:translateY(4px);opacity:0}}
@keyframes sink{0%{transform:translateY(-34px);opacity:0}35%{opacity:.5}100%{transform:translateY(46px);opacity:0}}
@keyframes drop{0%{transform:translateY(0);opacity:1}100%{transform:translateY(30px);opacity:0}}

@container (orientation:portrait){
  .hist .box:not(.tmp){grid-column:span 2}
  .hist{gap:clamp(6px,1cqh,12px);max-width:680px;padding-inline:clamp(10px,3cqw,24px)}
  .grid{max-width:680px;grid-template:"head" auto "tank" minmax(0,1fr) "flow" auto "stat" auto "ctl" auto / minmax(0,1fr);padding:clamp(6px,1.1cqh,16px) clamp(10px,3cqw,24px);gap:clamp(6px,1cqh,12px)}
  .head{text-align:center}.head h1{font-size:clamp(18px,2.9cqh,32px)}.head p{font-size:clamp(13px,1.8cqh,17px)}
  .rate{padding:clamp(6px,1cqh,13px) clamp(10px,2.8cqw,20px)}
  .num{font-size:clamp(26px,3.8cqh,46px)}
  .row{min-height:clamp(44px,6cqh,58px)}
}
@container (max-width:560px) and (orientation:portrait){.ctl{grid-template-columns:repeat(2,minmax(0,1fr))}.hist .box{grid-column:span 2}}
@container (orientation:landscape) and (max-width:1040px){.grid{grid-template-columns:minmax(0,.62fr) minmax(0,1fr)}}
@container (orientation:landscape) and (max-height:460px){
  .rate{padding:4px 10px;gap:3px}.num{font-size:24px}.sums{padding-top:3px}.sums>div{display:flex;flex-direction:column}
  .row{padding:3px 10px;min-height:42px}.row.sel label{font-size:11.5px}.row label{font-size:13px}
}
@container (orientation:landscape) and (max-width:720px){.ctl{grid-template-columns:repeat(3,minmax(0,1fr))}.row:first-child{grid-column:span 3}.row{min-height:38px}.sw{height:38px}}
@container (max-height:800px) and (orientation:portrait) and (max-width:560px){.arrow{width:22px;height:22px}.rate .top{gap:6px;font-size:13.5px}.unit{font-size:12px}.amount{gap:.3em}}
@container (max-width:900px){.seg button{padding:0 9px}.hist .box{padding-inline:10px}.hbar{gap:8px}}
@container (max-width:700px){.long{display:none}.short{display:inline}.seg button{padding:0 7px}}
@media (prefers-reduced-motion:reduce){*,*::before{animation:none!important;transition:none!important}.sink,.bub,.drop{opacity:0}.rip{opacity:.4}}
`;

const ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v16M5 13l7 7 7-7"/></svg>';
const ARROW_UP = ARROW.replace('M12 4v16M5 13l7 7 7-7', 'M12 20V4M5 11l7-7 7 7');

const RANGES = ['Day', 'Week', 'Month', 'Year'];
const SUMS = `<div class="sums"><div><span>Today</span><strong>–</strong></div><div><span>7 days</span><strong>–</strong></div><div><span>30 days</span><strong>–</strong></div></div>`;

const TEMPLATE = `<style>${STYLE}</style>
<div class="root"><div class="grid">
  <button class="tank" data-e="${E.percentage}" aria-label="Water tank">
    <svg viewBox="22 6 392 408" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <defs>
        <linearGradient id="wg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--w-a)"/><stop offset="1" stop-color="var(--w-b)"/></linearGradient>
        <linearGradient id="sg" x1="0" x2="1"><stop offset="0" stop-color="#001a33" stop-opacity=".28"/><stop offset=".22" stop-color="#fff" stop-opacity=".16"/><stop offset=".45" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#001a33" stop-opacity=".32"/></linearGradient>
        <clipPath id="ct"><path id="shapeClip"/></clipPath>
        <clipPath id="cw"><path id="waterClip"/></clipPath>
        <clipPath id="cd"><path id="dryClip"/></clipPath>
      </defs>
      <path class="pipe" stroke-width="14" d="M30 24H${CX}V46"/>
      <g class="fx in"><path class="run" stroke-width="8" d="M30 24H${CX}V46"/><path class="dash" stroke-width="4" d="M30 24H${CX}V46"/></g>
      <g id="outPipe"><path class="pipe" stroke-width="14" d="M0 0H42V20"/>
        <g class="fx out"><path class="run" stroke-width="8" d="M0 0H42V20"/><path class="dash" stroke-width="4" d="M0 0H42V20"/>
          <ellipse class="drop" cx="42" cy="26" rx="3.4" ry="5" fill="var(--w-a)"/><ellipse class="drop" style="animation-delay:-.55s" cx="42" cy="26" rx="2.8" ry="4.4" fill="var(--w-a)"/></g></g>
      <path id="glass" fill="var(--glass)"/>
      <ellipse id="floor" fill="none" stroke="var(--rim)" stroke-width="1" opacity=".5"/>
      <g clip-path="url(#ct)" class="water">
        <path id="body" fill="url(#wg)"/>
        <g clip-path="url(#cw)">
          <g id="waves"><path class="wv" d="${wave(44, 11, 140)}" fill="var(--w-b)" opacity=".28"/><path class="wv b" d="${wave(92, 13, 140)}" fill="var(--w-b)" opacity=".3"/></g>
          <g class="fx out" id="sinks" stroke="#fff" stroke-width="3" stroke-linecap="round" fill="none">
            ${[[-92, 0], [-46, -1.6], [0, -.7], [46, -2.2], [92, -1.1]].map(([x, d]) => `<path class="sink" style="animation-delay:${d}s" d="M${CX + x - 9} 0l9 8 9-8"/>`).join('')}
          </g>
        </g>
        <ellipse id="surface" fill="var(--w-top)"/>
        <ellipse id="surface2" fill="#fff" opacity=".22"/>
        <g class="fx in">
          <rect id="stream" x="${CX - 6}" width="12" rx="6" fill="var(--w-a)"/><line id="streamDash" class="dash" x1="${CX}" x2="${CX}" stroke-width="4"/>
          <g id="splash" fill="none" stroke="#fff" stroke-width="2"><ellipse class="rip" rx="78" ry="11"/><ellipse class="rip" style="animation-delay:-.7s" rx="78" ry="11"/><ellipse class="rip" style="animation-delay:-1.4s" rx="78" ry="11"/></g>
          <g id="bubbles" fill="#fff">${[[-22, 3, 0], [-9, 4, -.9], [5, 2.6, -1.5], [16, 3.6, -.4], [27, 2.4, -1.9]].map(([x, r, d]) => `<circle class="bub" style="animation-delay:${d}s" cx="${CX + x}" cy="0" r="${r}"/>`).join('')}</g>
        </g>
      </g>
      <path id="shade" fill="url(#sg)"/>
      <path id="outline" fill="none" stroke="var(--rim)" stroke-width="2"/>
      <path id="shine" fill="none" stroke="var(--shine)" stroke-width="7" stroke-linecap="round"/>
      <g id="ticks"></g>
      <text class="lbl" y="35" id="tankTempLabel"><tspan x="22" dy=".88em">Tank</tspan><tspan x="22" dy="1.05em" id="tankTemp"></tspan></text>
      <g class="dry" clip-path="url(#cd)"><text class="pct" x="${CX}" y="262"></text><text class="lit" x="${CX}" y="298"></text></g>
      <g class="wet" clip-path="url(#cw)"><text class="pct" x="${CX}" y="262"></text><text class="lit" x="${CX}" y="298"></text></g>
    </svg>
  </button>
  <div class="head" role="status"><h1></h1><p></p></div>
  <div class="flow">
    <button class="box rate down" data-e="${E.volume}"><div class="now"><div class="top"><div class="arrow">${ARROW}</div>Using</div><div class="amount"><div class="num"></div><div class="unit"></div></div></div>${SUMS}</button>
    <button class="box rate up" data-e="${E.volume}"><div class="now"><div class="top"><div class="arrow">${ARROW_UP}</div>Filling</div><div class="amount"><div class="num"></div><div class="unit"></div></div></div>${SUMS}</button>
  </div>
  <div class="box stat">
    <button id="pump" data-e="${E.pump}"><span>Pump</span><strong><i></i><em style="font-style:normal"></em></strong></button>
    <button id="well" data-e="${E.well}"><span>Well<b id="wellTemp"></b></span><strong><i></i><em style="font-style:normal"></em></strong></button>
    <button id="rec" data-e="${E.countdown}"><span><u class="long">Recovery countdown</u><u class="short">Countdown</u></span><strong><em style="font-style:normal"></em></strong><div class="bar"><u></u></div></button>
  </div>
  <div class="box ctl" role="group" aria-label="Controls">${CONTROLS.map(({ e, label }) => (e.startsWith('input_select.')
    ? `<div class="row sel"><label for="${e}">${label}</label><span class="pick"><select id="${e}"></select></span></div>`
    : `<div class="row"><label for="${e}">${label}</label><button class="sw" role="switch" id="${e}" aria-label="${label}"></button></div>`)).join('')}</div>
</div>
<div class="hist"><div class="box">
  <div class="hbar"><button class="name" data-e="${E.percentage}">Level</button><span class="read"></span>
    <div class="seg" role="group" aria-label="Time range"><button data-h="24" aria-pressed="true">24 h</button><button data-h="48" aria-pressed="false">2 days</button></div></div>
  <div class="plot" tabindex="0" role="img"><svg></svg></div>
</div><div class="box">
  <div class="hbar"><button class="name" data-e="${E.volume}">Used</button><span class="read" id="useRead"></span>
    <div class="seg" role="group" aria-label="Period">${RANGES.map((n) => `<button data-r="${n}" aria-pressed="${n === 'Week'}">${n}</button>`).join('')}</div></div>
  <div class="plot" id="usePlot" tabindex="0" role="img"><svg></svg></div>
</div>${TEMPS.map(({ e, name }) => `<div class="box tmp">
  <div class="hbar"><button class="name" data-e="${e}">${name}<span>&nbsp;temp</span></button><span class="read"></span>
    <div class="seg" role="group" aria-label="Period">${RANGES.map((n) => `<button data-c="${n}" aria-pressed="${n === 'Day'}">${n}</button>`).join('')}</div></div>
  <div class="plot" tabindex="0" role="img"><svg></svg></div>
</div>`).join('')}</div></div>`;

const Base = typeof HTMLElement === 'undefined' ? class {} : HTMLElement;

export class WaterDashboardCard extends Base {
  setConfig(config) { this._config = config; }
  getCardSize() { return 12; }
  getGridOptions() { return { columns: 'full' }; }

  connectedCallback() {
    if (!this.shadowRoot) {
      this.attachShadow({ mode: 'open' }).innerHTML = TEMPLATE;
      this.shadowRoot.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-e]');
        if (b) this.dispatchEvent(new CustomEvent('hass-more-info', { detail: { entityId: b.dataset.e }, bubbles: true, composed: true }));
      });
      this.shadowRoot.addEventListener('change', (ev) => { if (ev.target.matches('select')) this._set(ev.target.id, ev.target.value); });
      for (const sw of this.shadowRoot.querySelectorAll('.sw')) sw.addEventListener('click', () => this._set(sw.id, sw.getAttribute('aria-checked') === 'true' ? 'off' : 'on'));
      this._pending = {};
      this._hours = 24;
      for (const b of this.shadowRoot.querySelectorAll('[data-h]')) b.addEventListener('click', () => {
        this._hours = Number(b.dataset.h);
        for (const o of this.shadowRoot.querySelectorAll('[data-h]')) o.setAttribute('aria-pressed', String(o === b));
        this._hover = null;
        this._chart(true);
      });
      const plot = this.shadowRoot.querySelector('.plot');
      const point = (ev) => { this._hover = ev.clientX - plot.getBoundingClientRect().left; this._cursor(); };
      const leave = () => { this._hover = null; this._cursor(); };
      plot.addEventListener('pointermove', point);
      plot.addEventListener('pointerdown', point);
      plot.addEventListener('pointerleave', leave);
      plot.addEventListener('pointercancel', leave);
      plot.addEventListener('blur', leave);
      plot.addEventListener('keydown', (ev) => {
        const step = { ArrowLeft: -8, ArrowRight: 8 }[ev.key];
        if (!step || !this._view) return;
        ev.preventDefault();
        this._hover = Math.max(this._view.x0, Math.min(this._view.x1, (this._hover ?? this._view.x1) + step));
        this._cursor();
      });
      this._levels = [];
      this._pumps = [];
      this._range = 'Week';
      for (const b of this.shadowRoot.querySelectorAll('[data-r]')) b.addEventListener('click', () => {
        this._range = b.dataset.r;
        for (const o of this.shadowRoot.querySelectorAll('[data-r]')) o.setAttribute('aria-pressed', String(o === b));
        this._bar = null;
        this._loadMeter();
        this._bars(true);
      });
      const bars = this.shadowRoot.getElementById('usePlot');
      this._averages = {};
      this._panels = [...this.shadowRoot.querySelectorAll('.tmp')].map((box, i) => {
        const panel = { ...TEMPS[i], box, plot: box.querySelector('.plot'), range: 'Day', hover: null };
        const move = (x) => { panel.hover = x; this._pickTemp(panel); };
        for (const b of box.querySelectorAll('[data-c]')) b.addEventListener('click', () => {
          panel.range = b.dataset.c;
          for (const o of box.querySelectorAll('[data-c]')) o.setAttribute('aria-pressed', String(o === b));
          panel.hover = null;
          this._loadTemps();
          this._line(panel, true);
        });
        const aim = (ev) => move(ev.clientX - panel.plot.getBoundingClientRect().left);
        panel.plot.addEventListener('pointermove', aim);
        panel.plot.addEventListener('pointerdown', aim);
        panel.plot.addEventListener('pointerleave', (ev) => { if (ev.pointerType !== 'touch') move(null); });
        panel.plot.addEventListener('blur', () => move(null));
        panel.plot.addEventListener('keydown', (ev) => {
          const step = { ArrowLeft: -8, ArrowRight: 8 }[ev.key];
          if (!step || !panel.view) return;
          ev.preventDefault();
          move(Math.max(panel.view.x0, Math.min(panel.view.x1, (panel.hover ?? panel.view.x1) + step)));
        });
        return panel;
      });
      const pick = (i) => { if (this._bar !== i) { this._bar = i; this._pickBar(); } };
      const aim = (ev) => {
        const v = this._barView;
        if (v) pick(Math.max(0, Math.min(v.last, Math.floor((ev.clientX - bars.getBoundingClientRect().left - v.x0) / v.slot))));
      };
      bars.addEventListener('pointermove', aim);
      bars.addEventListener('pointerdown', aim);
      // After a tap the bar stays selected, so its value can be read.
      bars.addEventListener('pointerleave', (ev) => { if (ev.pointerType !== 'touch') pick(null); });
      bars.addEventListener('blur', () => pick(null));
      bars.addEventListener('keydown', (ev) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[ev.key];
        if (!step || !this._barView) return;
        ev.preventDefault();
        pick(Math.max(0, Math.min(this._barView.last, (this._bar ?? this._barView.last + 1) + step)));
      });
    }
    this._fit = () => {
      // Position on an unscrolled page, whichever element does the scrolling.
      let top = this.getBoundingClientRect().top;
      for (let n = this; n; n = n.assignedSlot || n.parentNode || n.host) top += n.scrollTop || 0;
      top = Math.max(0, top);
      const root = this.shadowRoot.querySelector('.root');
      const full = Math.max(300, window.innerHeight - top);
      const space = full - (parseFloat(getComputedStyle(root).paddingBottom) || 0);
      const portrait = full >= this.clientWidth;
      const chart = Math.round(portrait ? Math.max(118, Math.min(180, space * 0.16)) : Math.max(112, Math.min(200, space * 0.185)));
      // Rows of graphs share the screen when there is room. The others go just below, on phones all of them, so the tank stays big.
      // Two by two. On upright screens the first two are full width, and on phones all four.
      const rows = !portrait ? 2 : this.clientWidth > 560 ? 3 : 4;
      let shown = rows === 4 ? 0 : rows;
      while (shown > 0 && space - shown * chart < (!portrait ? 400 : this.clientWidth > 560 ? 720 : 560)) shown--;
      const rest = space - shown * chart;
      root.classList.toggle('below', shown < rows);
      this.style.setProperty('--h', `${full}px`);
      this.style.setProperty('--ch', `${chart}px`);
      this.style.setProperty('--rows', rows);
      this.style.setProperty('--gh', `${Math.floor(portrait ? rest : Math.min(rest, Math.max(440, space * 0.62)))}px`);
      this.style.setProperty('--below', `${(rows - shown) * chart}px`);
      // Keep the tank's small labels at a readable size, however small the drawing gets.
      const tank = this.shadowRoot.querySelector('.tank');
      const scale = Math.min(tank.clientWidth / 392, tank.clientHeight / 408) || 1;
      this._chart();
      this._bars();
      for (const p of this._panels) this._line(p);
      this.style.setProperty('--lbl', `${Math.max(14, Math.min(22, 11.5 / scale))}px`);
    };
    this._onVisible = () => { if (!document.hidden) { this._fit(); this._load(); } };
    window.addEventListener('resize', this._fit);
    document.addEventListener('visibilitychange', this._onVisible);
    this._ro = new ResizeObserver(this._fit);
    this._ro.observe(this);
    this._ro.observe(this.shadowRoot.querySelector('.tank'));
    requestAnimationFrame(this._fit);
    this._tick = setInterval(() => this._render(), 10000);
    this._reload = setInterval(() => this._load(), 5 * MIN * 1000);
    if (this._hass) { this._theme(); this._load(); this._render(); }
  }

  disconnectedCallback() {
    window.removeEventListener('resize', this._fit);
    document.removeEventListener('visibilitychange', this._onVisible);
    this._ro.disconnect();
    clearInterval(this._tick);
    clearInterval(this._reload);
    cancelAnimationFrame(this._raf);
  }

  set hass(hass) {
    const old = this._hass;
    this._hass = hass;
    if (!this.shadowRoot) return;
    this._theme();
    if (!old) { this._load(); this._render(); return; }
    if (WATCHED.some((id) => old.states[id] !== hass.states[id])) {
      this._append();
      this._render();
    } else if (TEMPS.some(({ e }) => old.states[e] !== hass.states[e])) this._temps();
  }

  // Hidden while a board is offline, because Home Assistant keeps showing its last reading.
  _temps() {
    for (const { e, online, at, before } of TEMPS) {
      const s = this._hass.states[e];
      const on = this._hass.states[online];
      const v = s && on && on.state === 'on' ? parseFloat(s.state) : NaN;
      const t = Number.isFinite(v) ? `${before}${v.toFixed(1).replace('-', '−')} ${(s.attributes && s.attributes.unit_of_measurement) || '°C'}` : '';
      const el = this.shadowRoot.querySelector(at);
      if (el.textContent !== t) el.textContent = t;
    }
    const label = this.shadowRoot.getElementById('tankTempLabel');
    label.style.display = label.lastElementChild.textContent ? '' : 'none';
  }

  _theme() { this.toggleAttribute('dark', !!(this._hass.themes && this._hass.themes.darkMode)); }

  _s(key) { const s = this._hass.states[E[key]]; return s ? s.state : undefined; }
  _n(key, fallback) { const v = parseFloat(this._s(key)); return Number.isFinite(v) ? v : fallback; }

  _geometry() {
    const height = this._n('height', 200);
    return { height, full: height - this._n('margin', 0), cylinder: this._n('cylinder', 150), radius: this._n('radius', 80), angle: this._n('angle', 30) };
  }

  // Raw distances are kept, and turned into heights when used.
  _append() {
    const push = (list, id, ok) => {
      const s = this._hass.states[id];
      if (!s || !ok(s.state)) return;
      const t = Date.parse(s.last_updated) / 1000;
      if (!list.length || t > list[list.length - 1].t) list.push({ t, v: s.state });
    };
    push(this._levels, E.distance, () => true);
    push(this._pumps, E.pump, () => true);
  }

  async _load() {
    if (this._loading || !this._hass) return;
    this._loading = true;
    try {
      const res = await this._hass.callWS({
        type: 'history/history_during_period',
        start_time: new Date(Date.now() - 48 * 3600 * 1000).toISOString(),
        entity_ids: [E.distance, E.pump],
        minimal_response: true, no_attributes: true, significant_changes_only: false,
      });
      const read = (id) => (res[id] || []).map((p) => ({ t: p.lu ?? p.lc, v: p.s }));
      this._levels = read(E.distance);
      this._pumps = read(E.pump);
      this._historyFailed = false;
    } catch (err) {
      this._historyFailed = true;
      console.warn('water-dashboard: could not read history', err);
    }
    this._loading = false;
    this._append();
    this._render();
    this._loadMeter();
    this._loadTemps();
  }

  // Hourly statistics for everything older than two days. They only change once an hour, and a whole year is only
  // fetched when the year is on show.
  async _loadMeter() {
    if (!this._hass) return;
    const now = Date.now() / 1000;
    const hour = Math.floor(now / 3600) * 3600;
    const from = this._range === 'Year' ? this._periods('Year', now)[0].from - 3600 : hour - 31 * 86400;
    if (this._meterLoading || (this._meterHour === hour && this._meter.from <= from)) return;
    this._meterLoading = true;
    this._meterFailed = false;
    // The readings of the last two days take over here. The margin keeps this inside them until the next hour.
    const joint = hour - 46 * 3600;
    try {
      const res = await this._hass.callWS({
        type: 'recorder/statistics_during_period', statistic_ids: [METER], period: 'hour', types: ['sum'],
        start_time: new Date(from * 1000).toISOString(), end_time: new Date(joint * 1000).toISOString(),
      });
      const rows = (res[METER] || []).filter((p) => Number.isFinite(p.sum)).map((p) => ({ t: p.start / 1000 + 3599, v: p.sum }));
      this._meter = { joint, rows, from };
      this._meterHour = hour;
    } catch (err) {
      this._meterFailed = true;
      console.warn('water-dashboard: could not read statistics', err);
    }
    this._meterLoading = false;
    this._rebuilt = null;
    this._render();
    // The year may have been chosen while the shorter period was loading.
    if (!this._meterFailed && this._range === 'Year') this._loadMeter();
  }

  // Date and time where the tank is, wherever the dashboard is opened.
  _local(t) {
    this._clock = this._clock || new Intl.DateTimeFormat('en-GB', { day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23', timeZone: this._hass.config && this._hass.config.time_zone });
    return Object.fromEntries(this._clock.formatToParts(t * 1000).map((p) => [p.type, Number(p.value)]));
  }

  _midnight(t) {
    const into = (x) => { const c = this._local(x); return c.hour * 3600 + c.minute * 60 + c.second; };
    const m = Math.floor(t) - into(t);
    const off = into(m); // not 0 on the day the clocks change
    return m - off + (off > 43200 ? 86400 : 0);
  }

  // The bars of a range, oldest first: [{from, to}] in seconds. All of them end with today.
  _periods(range, now) {
    const today = this._midnight(now);
    const noon = 12 * 3600; // stepping by noons keeps clock changes from skipping a day
    const starts = [];
    if (range === 'Day') for (let i = 0; i <= 24; i++) starts.push(today + i * 3600);
    else if (range === 'Year') {
      let first = this._midnight(today + noon - (this._local(now).day - 1) * 86400);
      starts.push(this._midnight(first + 32 * 86400));
      starts[0] = this._midnight(starts[0] + noon - (this._local(starts[0] + noon).day - 1) * 86400);
      for (let i = 0; i < 12; i++) {
        starts.unshift(first);
        const before = first - noon;
        first = this._midnight(before - (this._local(before).day - 1) * 86400);
      }
    } else for (let i = range === 'Week' ? 6 : 29; i >= -1; i--) starts.push(this._midnight(today + noon - i * 86400));
    return starts.slice(0, -1).map((from, i) => ({ from, to: starts[i + 1] }));
  }

  // All the water used and filled that is known about, as moves from waterMoves, and since when.
  _history(g, heights) {
    let levels = heights;
    const key = JSON.stringify(g);
    if (this._meter && this._meter.rows.length && heights.length) {
      const { joint, rows } = this._meter;
      const older = heights.filter((p) => p.t <= joint);
      const at = (older.length ? older[older.length - 1] : heights[0]).v;
      if (!this._rebuilt || this._rebuilt.key !== key) this._rebuilt = { key, levels: rebuildLevels(g, rows, at) };
      levels = [...this._rebuilt.levels, { t: joint, v: at }, ...heights.filter((p) => p.t > joint)];
    }
    return { moves: waterMoves(g, levels), since: levels.length ? levels[0].t : Infinity };
  }

  // Litres used and filled today and in the last 7 and 30 days, today included. null = not known.
  _totals({ moves, since }, now) {
    return ['Day', 'Week', 'Month'].map((range, i) => {
      const start = this._periods(range, now)[0].from;
      // Show nothing rather than a sum for only part of the period.
      if (since === Infinity || (i > 0 && since > start + 6 * 3600)) return null;
      return moves.reduce((sum, m) => (m.t >= start ? { used: sum.used + m.used, filled: sum.filled + m.filled } : sum), { used: 0, filled: 0 });
    });
  }

  // Litres used as bars: hours of today, the last 7 or 30 days, or the last 12 months.
  _bars(animate = false) {
    if (!this._hass || !this.shadowRoot || !this._past) return;
    const plot = this.shadowRoot.getElementById('usePlot');
    const svg = plot.querySelector('svg');
    const W = plot.clientWidth;
    const H = plot.clientHeight;
    if (W < 50 || H < 30) return;
    const now = Date.now() / 1000;
    const range = this._range;
    const periods = this._periods(range, now);
    const { moves, since } = this._past;
    const ready = range === 'Day' ? since !== Infinity : this._meter && this._meter.from <= periods[0].from;
    if (!ready) {
      this._barView = null;
      svg.innerHTML = `<text class="none" x="${W / 2}" y="${H / 2}">${this._meterFailed || this._historyFailed ? 'Could not load the history' : 'Loading'}</text>`;
      this._pickBar();
      return;
    }
    const readings = this._meter && this._meter.rows.length ? this._meter.joint : since;
    for (const p of periods) { p.used = 0; p.known = Math.max(0, Math.min(p.to, now) - Math.max(p.from, readings)); }
    const add = (list, each) => {
      let i = 0;
      for (const x of list) {
        while (i < periods.length && x.t >= periods[i].to) i++;
        if (i === periods.length) break;
        if (x.t >= periods[i].from) each(periods[i], x);
      }
    };
    add(moves, (p, m) => { p.used += m.used; });
    if (this._meter) add(this._meter.rows, (p) => { p.known += 3600; });
    for (const p of periods) p.part = p.from < now && p.known < 0.9 * (Math.min(p.to, now) - p.from) - 3600;
    const last = periods.filter((p) => p.from <= now).length - 1;
    const total = periods.reduce((sum, p) => sum + p.used, 0);

    const x0 = 42;
    const x1 = W - 4;
    const y0 = 6;
    const y1 = H - 17;
    const top = Math.max(10, ...periods.map((p) => p.used));
    const lines = Math.max(1, Math.min(4, Math.floor((y1 - y0) / 24)));
    let step = 1;
    for (let k = 0; step * lines < top; k++) step = [1, 2, 5][k % 3] * 10 ** Math.floor(k / 3);
    const max = Math.ceil(top / step) * step;
    const slot = (x1 - x0) / periods.length;
    const width = Math.min(28, Math.max(2, slot - Math.max(2, slot * 0.25)));
    const Y = (v) => y1 - (v / max) * (y1 - y0);
    let grid = '';
    for (let v = 0; v <= max; v += step) grid += `<path class="gl" d="M${x0} ${Y(v)}H${x1}"/><text class="ax" text-anchor="end" x="${x0 - 6}" y="${Y(v) + 4}">${fmt(v)}</text>`;
    const every = [1, 2, 3, 4, 5, 6, 12].find((n) => slot * n >= (range === 'Day' ? 38 : range === 'Month' ? 24 : 30)) || 12;
    let shapes = '';
    let labels = '';
    periods.forEach((p, i) => {
      const mid = x0 + slot * (i + 0.5);
      if (range === 'Day' ? i % every === 0 : (periods.length - 1 - i) % every === 0) labels += `<text class="ax" text-anchor="middle" x="${mid.toFixed(1)}" y="${H - 2}">${this._barName(p, range, true)}</text>`;
      if (p.used <= 0) return;
      const y = Math.min(Y(p.used), y1 - 1);
      const r = Math.min(4, width / 2, y1 - y);
      const [a, b] = [mid - width / 2, mid + width / 2];
      shapes += `<path class="br${p.part ? ' part' : ''}" data-i="${i}" d="M${a.toFixed(1)} ${y1}V${(y + r).toFixed(1)}Q${a.toFixed(1)} ${y.toFixed(1)} ${(a + r).toFixed(1)} ${y.toFixed(1)}H${(b - r).toFixed(1)}Q${b.toFixed(1)} ${y.toFixed(1)} ${b.toFixed(1)} ${(y + r).toFixed(1)}V${y1}Z"/>`;
    });
    const drawing = grid + labels + shapes;
    this._barView = { periods, range, last, total, x0, slot, narrow: W < 380 };
    if (animate || this._barDrawing !== drawing) {
      this._barDrawing = drawing;
      svg.innerHTML = drawing;
    }
    if (animate || !this._barred) {
      this._barred = true;
      svg.classList.remove('new');
      svg.getBoundingClientRect();
      svg.classList.add('new');
      clearTimeout(this._growing);
      this._growing = setTimeout(() => svg.classList.remove('new'), 900);
    }
    plot.setAttribute('aria-label', `Litres used, ${{ Day: 'today by hour', Week: 'last 7 days', Month: 'last 30 days', Year: 'last 12 months' }[range]}. Total ${fmtTotal(total)}. Use the arrow keys to read each bar.`);
    this._pickBar();
  }

  // One temperature as a line.
  _line(panel, animate = false) {
    if (!this._hass || !panel) return;
    const { plot, range, e } = panel;
    const svg = plot.querySelector('svg');
    const W = plot.clientWidth;
    const H = plot.clientHeight;
    if (W < 50 || H < 30) return;
    const now = Date.now() / 1000;
    const { days, seconds } = SPANS[range];
    const from = now - days * 86400;
    const have = this._averages[range] || {};
    const kept = (have.rows && have.rows[e]) || [];
    const start = kept.length ? kept[0].t - seconds / 2 : now;
    const points = [...averages(((this._seed && this._seed[e]) || []).filter((p) => p.t < start), seconds), ...kept].filter((p) => p.t >= from && p.t <= now);
    const s = this._hass.states[e];
    const online = this._hass.states[panel.online];
    const live = s && online && online.state === 'on' ? parseFloat(s.state) : NaN;
    // Not next to whole-day averages, where it would look like a jump.
    if (Number.isFinite(live) && range !== 'Year') points.push({ t: now, v: live });
    if (!have.rows || points.length < 2) {
      panel.view = null;
      svg.innerHTML = `<text class="none" x="${W / 2}" y="${H / 2}">${have.failed ? 'Could not load the history' : have.rows ? 'No readings yet' : 'Loading'}</text>`;
      this._pickTemp(panel);
      return;
    }
    const segments = [];
    points.forEach((p, i) => { if (!i || p.t - points[i - 1].t > seconds * 3.5) segments.push([]); segments[segments.length - 1].push(p); });
    const values = points.map((p) => p.v);
    const [low, high] = [Math.min(...values), Math.max(...values)];
    const [x0, x1, y0, y1] = [34, W - 6, 6, H - 17];
    const lines = Math.max(1, Math.min(4, Math.floor((y1 - y0) / 24)));
    const pad = Math.max(1, (high - low) * 0.08);
    const [min, max] = [low - pad, high + pad];
    const step = [1, 2, 5, 10, 20, 50].find((n) => Math.floor(max / n) - Math.ceil(min / n) < lines) || 100;
    const X = (t) => x0 + ((t - from) / (now - from)) * (x1 - x0);
    const Y = (v) => y1 - ((v - min) / (max - min)) * (y1 - y0);
    let grid = '';
    for (let v = Math.ceil(min / step) * step; v <= max; v += step) grid += `<path class="gl" d="M${x0} ${Y(v)}H${x1}"/><text class="ax" text-anchor="end" x="${x0 - 6}" y="${Y(v) + 4}">${String(v).replace('-', '−')}°</text>`;
    // Labels on round hours, or where a day or month begins.
    let marks = this._periods(range, now);
    if (range === 'Day') marks = [...marks.map((p) => ({ from: p.from - 86400 })), ...marks];
    const gap = ((marks[1].from - marks[0].from) / (now - from)) * (x1 - x0);
    const every = [1, 2, 3, 4, 5, 6, 12].find((n) => gap * n >= (range === 'Day' ? 46 : 32)) || 12;
    let labels = '';
    marks.forEach((p, i) => {
      const x = X(p.from);
      if ((marks.length - i) % every || x < x0 + 10 || x > x1 - 14) return;
      labels += `<text class="ax" text-anchor="middle" x="${x.toFixed(1)}" y="${H - 2}">${this._barName(p, range, true)}</text>`;
    });
    // Say why the left side is empty while the history is still short.
    const first = X(points[0].t);
    const note = first - x0 > 130 ? `<text class="none" x="${(x0 + first) / 2}" y="${(y0 + y1) / 2 + 4}">No data before ${this._time(points[0].t, { day: 'numeric', month: 'short' })}</text>` : '';
    const end = points[points.length - 1];
    svg.innerHTML = `${grid}${labels}${note}
      ${segments.map((g) => `<path class="ln" pathLength="1" d="${g.map((p, i) => `${i ? 'L' : 'M'}${X(p.t).toFixed(1)} ${Y(p.v).toFixed(1)}`).join('')}"/>`).join('')}
      <circle class="dot" cx="${X(end.t)}" cy="${Y(end.v)}" r="4.5"/><g class="cur"></g>`;
    panel.view = { points, X, Y, x0, x1, y0, y1, low, high, narrow: W < 400, tight: W < 310 };
    panel.box.classList.toggle('narrow', W < 400);
    if (animate || !panel.drawn) {
      panel.drawn = true;
      svg.classList.remove('new');
      svg.getBoundingClientRect();
      svg.classList.add('new');
      clearTimeout(panel.drawing);
      panel.drawing = setTimeout(() => svg.classList.remove('new'), 1700);
    }
    plot.setAttribute('aria-label', `${panel.name} temperature, ${{ Day: 'last 24 hours', Week: 'last 7 days', Month: 'last 30 days', Year: 'last 12 months' }[range]}. Lowest ${low.toFixed(1)}, highest ${high.toFixed(1)}, now ${end.v.toFixed(1)} degrees. Use the arrow keys to read values.`);
    this._pickTemp(panel);
  }

  // The lowest and highest temperature, or the value being pointed at.
  _pickTemp(panel) {
    const read = panel.box.querySelector('.read');
    const cur = panel.box.querySelector('.cur');
    const v = panel.view;
    if (!v) { read.textContent = ''; return; }
    const deg = (n) => n.toFixed(1).replace('-', '−');
    if (panel.hover === null) {
      cur.innerHTML = '';
      read.textContent = v.narrow ? `${v.tight ? Math.round(v.low) : deg(v.low)} to ${v.tight ? Math.round(v.high) : deg(v.high)}°`.replace(/-/g, '−') : `Low ${deg(v.low)}° · High ${deg(v.high)}°`;
      return;
    }
    const p = v.points.reduce((a, b) => (Math.abs(v.X(b.t) - panel.hover) < Math.abs(v.X(a.t) - panel.hover) ? b : a));
    const clock = { hour: '2-digit', minute: '2-digit' };
    const date = { day: 'numeric', month: 'short' };
    const when = this._time(p.t, { Day: clock, Week: { weekday: 'short', ...clock }, Month: v.narrow ? date : { ...date, ...clock }, Year: date }[panel.range]);
    cur.innerHTML = `<path class="cross" d="M${v.X(p.t)} ${v.y0}V${v.y1}"/><circle class="dot" cx="${v.X(p.t)}" cy="${v.Y(p.v)}" r="4.5"/>`;
    read.innerHTML = `<b>${deg(p.v)}°</b> · ${when}`;
  }

  _barName(p, range, short) {
    const f = (o) => new Intl.DateTimeFormat((this._hass.locale || {}).language, { ...o, timeZone: this._hass.config && this._hass.config.time_zone }).format((p.from + 60) * 1000);
    if (range === 'Day') { const h = this._local(p.from + 60).hour; return short ? `${h}:00` : `${h}:00 to ${(h + 1) % 24}:00`; }
    if (range === 'Year') return f({ month: short ? 'short' : 'long' });
    if (range === 'Month' && short) return f({ day: 'numeric' });
    return short ? f({ weekday: 'short' }) : f({ weekday: 'short', day: 'numeric', month: 'short' });
  }

  // The total, or the value of the bar being pointed at.
  _pickBar() {
    const read = this.shadowRoot.getElementById('useRead');
    const svg = this.shadowRoot.querySelector('#usePlot svg');
    const v = this._barView;
    const p = v && this._bar !== null && this._bar !== undefined ? v.periods[this._bar] : null;
    svg.classList.toggle('pick1', !!p);
    for (const b of svg.querySelectorAll('.br')) b.classList.toggle('at', Number(b.dataset.i) === this._bar);
    if (!v) read.textContent = '';
    else if (!p) read.textContent = `${v.narrow ? '' : 'Total '}${fmtTotal(v.total)}`;
    else read.innerHTML = `<b>${fmtTotal(p.used)}</b> · ${this._barName(p, v.range, v.narrow && (v.range === 'Day' || v.range === 'Year'))}${p.part ? (v.narrow ? ' · part' : ' · data missing') : ''}`;
  }

  // Average temperatures for the ranges on show, refreshed when a new average is due.
  async _loadTemps() {
    if (!this._hass) return;
    const ids = TEMPS.map(({ e }) => e);
    const now = Date.now() / 1000;
    if (!this._seed && now < KEPT_SINCE + 2 * 86400) {
      this._seed = {};
      this._hass.callWS({
        type: 'history/history_during_period', start_time: new Date((now - 48 * 3600) * 1000).toISOString(), entity_ids: ids,
        minimal_response: true, no_attributes: true, significant_changes_only: false,
      }).then((res) => {
        for (const id of ids) this._seed[id] = averages((res[id] || []).map((p) => ({ t: p.lu ?? p.lc, v: parseFloat(p.s) })).filter((p) => Number.isFinite(p.v)), 5 * MIN);
        for (const p of this._panels) this._line(p);
      }).catch((err) => { this._seed = null; console.warn('water-dashboard: could not read temperatures', err); });
    }
    for (const range of new Set(this._panels.map((p) => p.range))) {
      const { days, period, seconds } = SPANS[range];
      const due = Math.floor(now / Math.min(seconds, 3600));
      const have = this._averages[range] || (this._averages[range] = {});
      if (have.due === due || have.loading) continue;
      have.loading = true;
      this._hass.callWS({
        type: 'recorder/statistics_during_period', statistic_ids: ids, period, types: ['mean'],
        start_time: new Date((now - days * 86400) * 1000).toISOString(),
      }).then((res) => {
        have.rows = Object.fromEntries(ids.map((id) => [id, (res[id] || []).filter((p) => Number.isFinite(p.mean)).map((p) => ({ t: (p.start + p.end) / 2000, v: p.mean }))]));
        have.due = due;
        have.failed = false;
      }).catch((err) => { have.failed = true; console.warn('water-dashboard: could not read temperature averages', err); })
        .then(() => { have.loading = false; for (const p of this._panels) if (p.range === range) this._line(p); });
    }
  }

  async _set(id, value) {
    const [domain] = id.split('.');
    // Both of these interrupt the boards, so ask first.
    const warning = id === E.recoverTime ? 'This stops the pump if it is running and restarts the well wait. Change it?'
      : id === E.holiday && value === 'off' ? 'Turning holiday mode off restarts both boards. Continue?' : '';
    if (warning && !window.confirm(warning)) { this._controls(); return; }
    let mine = { value };
    this._pending[id] = mine;
    const later = (ms) => setTimeout(() => { if (this._pending[id] === mine) { delete this._pending[id]; this._controls(); } }, ms);
    this._controls();
    try {
      if (domain === 'input_select') await this._hass.callService(domain, 'select_option', { entity_id: id, option: value });
      else await this._hass.callService(domain, value === 'on' ? 'turn_on' : 'turn_off', { entity_id: id });
      later(1500); // the new state normally arrives with the reply; after that, show what Home Assistant has
    } catch (err) {
      if (this._pending[id] !== mine) return;
      this._pending[id] = mine = { error: true };
      later(6000);
    }
    this._controls();
  }

  _controls() {
    if (!this._hass || !this.shadowRoot) return;
    const start = this._n('start', null);
    const stop = this._n('stop', null);
    for (const { e, label, unit = '' } of CONTROLS) {
      const el = this.shadowRoot.getElementById(e);
      const s = this._hass.states[e];
      const p = this._pending[e] || {};
      const off = !s || ['unavailable', 'unknown'].includes(s.state);
      const value = p.value ?? (s && s.state);
      el.disabled = off;
      el.classList.toggle('busy', !!p.value && (!s || s.state !== p.value));
      if (el.matches('select')) {
        const options = off ? ['–'] : s.attributes.options || [s.state];
        const key = options.join();
        if (el.dataset.key !== key) { el.dataset.key = key; el.replaceChildren(...options.map((o) => new Option(off ? o : `${o}${unit}`.replace('-', '−'), o))); }
        if (!off && el.value !== value) el.value = value;
      } else el.setAttribute('aria-checked', String(value === 'on'));
      let note = '';
      if (p.error) note = 'Not saved, try again';
      else if (e === E.start && start !== null && stop !== null && start >= stop) note = `Must be below ${stop}%`;
      const name = el.closest('.row').querySelector('label');
      name.classList.toggle('err', !!note);
      if (name.textContent !== (note || label)) name.textContent = note || label;
    }
  }

  _render() {
    if (!this._hass || !this.shadowRoot) return;
    this._controls();
    this._temps();
    const $ = (q) => this.shadowRoot.querySelector(q);
    const text = (el, t) => { if (el.textContent !== t) el.textContent = t; };
    const g = this._geometry();
    const now = Date.now() / 1000;
    const heights = this._heights(g).filter((p) => p.v !== null);
    const live = this._n('distance', null);
    const last = heights.length ? heights[heights.length - 1].v : null;
    const h = live !== null ? Math.max(0, g.height - live) : last;
    const pct = h === null ? null : Math.max(0, Math.min(100, (h / g.full) * 100));

    const tankOff = this._s('tankOnline') !== 'on';
    const pumpOff = this._s('pumpOnline') !== 'on';
    const pump = this._s('pump');
    const well = this._s('well');
    const intent = this._s('intent') === 'on';
    const start = this._n('start', null);
    const stop = this._n('stop', null);
    const wait = this._n('countdown', null);
    let flow = computeFlow(g, heights, this._pumps, now, this._n('interval', 10));
    if (tankOff || live === null) flow = { mode: 'unknown', up: null, down: null };

    /* Headline: the one thing worth knowing right now */
    let tone = '';
    let title;
    let sub;
    if (tankOff) [tone, title, sub] = ['bad', 'Tank sensor offline', h === null ? 'No level reading yet' : 'Showing the last known level'];
    else if (pumpOff) [tone, title, sub] = ['bad', 'Pump controller offline', 'The tank cannot refill until it reconnects'];
    else if (flow.stalled) [tone, title, sub] = ['warn', 'Pumping, but not filling', 'The level has not risen for 5 minutes'];
    else if (flow.mode === 'filling') {
      title = 'Filling the tank';
      if (flow.up > 0 && stop !== null && pct < stop) sub = `About ${duration(Math.max(1, (litres(g, (stop / 100) * g.full) - litres(g, h)) / flow.up))} to reach ${stop}%`;
      else sub = flow.up === null ? 'Measuring the flow' : 'Nearly there';
    } else if (this._s('holiday') === 'on') [title, sub] = ['Holiday mode', 'Automatic refills are off'];
    else if (this._s('frost') === 'True') [tone, title, sub] = ['warn', 'Frost protection', 'Refills are paused until it warms up'];
    else if (intent) {
      title = 'Waiting for the well';
      sub = wait > 0 ? `The pump can start in ${duration(wait)}` : well === 'EMPTY' ? 'The well is empty' : 'The pump should start soon';
    } else if (h === null || live === null) [title, sub] = ['Waiting for a reading', h === null ? 'The level appears with the next update' : 'Showing the last known level'];
    else if (pct < 20) [tone, title, sub] = ['bad', 'Water is low', 'The tank is not being refilled'];
    else if (start !== null && pct < start - 2) [tone, title, sub] = ['warn', 'Not refilling', `The level is below ${start}% but no refill has started`];
    else {
      title = flow.mode === 'using' ? 'Water in use' : 'All good';
      sub = start === null ? '' : `Refills automatically below ${start}%`;
    }
    text($('.head h1'), title);
    text($('.head p'), sub || '');
    $('.head').dataset.tone = tone;

    /* Flow */
    const rate = (sel, value, on, unit) => {
      const el = $(sel);
      el.classList.toggle('on', on);
      text(el.querySelector('.num'), fmtRate(value));
      text(el.querySelector('.unit'), unit);
    };
    const every = this._n('interval', 10);
    rate('.rate.down', flow.down, flow.down > 0, every === 1 ? 'L/min' : `L/${every}min`);
    rate('.rate.up', flow.up, flow.up > 0, 'L/min');

    this._past = this._history(g, heights);
    const totals = this._totals(this._past, now);
    for (const [sel, kind] of [['.rate.down', 'used'], ['.rate.up', 'filled']]) {
      $(sel).querySelectorAll('.sums strong').forEach((el, i) => text(el, fmtTotal(totals[i] && totals[i][kind])));
    }

    /* Pump, well, recovery */
    const stat = (id, state, label) => { const el = $(id); el.dataset.s = state; text(el.querySelector('em'), label); };
    if (pumpOff) stat('#pump', 'bad', 'Offline');
    else if (pump === 'ON') stat('#pump', 'run', 'Running');
    else if (pump === 'OFF') stat('#pump', intent ? 'warn' : '', intent ? 'Waiting' : 'Off');
    else stat('#pump', '', 'Unknown');
    if (well === 'FULL') stat('#well', 'ok', 'Full');
    else if (well === 'EMPTY') stat('#well', 'warn', 'Empty');
    else stat('#well', '', 'Unknown');
    const total = this._n('recoverTime', 120);
    // Always a time, 0 min included, so the tile still reads as a countdown when the well has recovered.
    stat('#rec', wait === 0 ? 'ok' : '', wait === null || pumpOff ? 'Unknown' : duration(wait));
    $('.bar').style.display = wait === null || pumpOff ? 'none' : '';
    $('.bar u').style.width = `${Math.max(0, Math.min(100, 100 - ((wait || 0) / total) * 100))}%`;

    /* Tank */
    const svg = $('.tank svg');
    svg.setAttribute('class', `${flow.stalled ? '' : flow.mode}${tankOff || live === null ? ' stale' : ''}`);
    $('.tank').setAttribute('aria-label', h === null ? 'Water tank, level unknown' : `Water tank, ${Math.round(pct)}%, ${fmt(litres(g, h))} litres`);
    for (const el of this.shadowRoot.querySelectorAll('.pct')) {
      const t = pct === null ? '–' : String(Math.round(pct));
      if (el.dataset.t !== t) { el.dataset.t = t; el.innerHTML = pct === null ? '–' : `${t}<tspan dx="4">%</tspan>`; }
    }
    for (const el of this.shadowRoot.querySelectorAll('.lit')) text(el, h === null ? 'No reading' : `${fmt(litres(g, h))} litres`);
    this._drawTank(g, start, stop);
    this._moveTo(g, h === null ? 0 : Math.min(h, g.full));
    this._chart();
    this._bars();
    for (const p of this._panels) this._line(p);
  }

  // Water height for every recorded reading. null marks a time without data.
  _heights(g) {
    return this._levels.map((p) => { const d = parseFloat(p.v); return { t: p.t, v: Number.isFinite(d) ? Math.max(0, g.height - d) : null }; });
  }

  // All times on the page are 24-hour times at the tank, wherever the dashboard is opened.
  _time(t, options) {
    const { locale = {}, config = {} } = this._hass;
    return new Intl.DateTimeFormat(locale.language, { ...options, ...(options.hour ? { hourCycle: 'h23' } : {}), timeZone: config.time_zone }).format(t * 1000);
  }

  _chart(animate = false) {
    if (!this._hass || !this.shadowRoot) return;
    const plot = this.shadowRoot.querySelector('.plot');
    const svg = plot.querySelector('svg');
    const W = plot.clientWidth;
    const H = plot.clientHeight;
    if (W < 50 || H < 30) return;
    const g = this._geometry();
    const now = Date.now() / 1000;
    const from = now - this._hours * 3600;
    const segments = levelSegments(this._heights(g).map((p) => ({ t: p.t, v: p.v === null ? null : Math.min(100, (p.v / g.full) * 100) })), from, now, Math.min(10, this._n('interval', 10)));
    const all = segments.flat();
    if (!all.length) {
      this._view = null;
      svg.innerHTML = `<text class="none" x="${W / 2}" y="${H / 2}">${this._historyFailed ? 'Could not load the history' : 'No readings yet'}</text>`;
      this._cursor();
      return;
    }
    const values = all.map((p) => p.v);
    const low = Math.min(...values);
    const high = Math.max(...values);
    const y1 = H - 17;
    const y0 = 6;
    const min = Math.max(0, Math.floor((low - 3) / 10) * 10);
    const max = Math.min(100, Math.ceil((high + 1) / 10) * 10);
    const x0 = 34;
    const x1 = W - 6;
    const X = (t) => x0 + ((t - from) / (now - from)) * (x1 - x0);
    const Y = (v) => y1 - ((v - min) / (max - min)) * (y1 - y0);
    this._view = { segments, X, Y, x0, x1, y0, y1, from, now, low, high, g };

    const count = Math.max(1, Math.min(4, Math.floor((y1 - y0) / 24)));
    const gap = [10, 20, 30, 40, 50].find((n) => (max - min) % n === 0 && (max - min) / n <= count) || max - min;
    let grid = '';
    for (let v = max; v >= min; v -= gap) grid += `<path class="gl" d="M${x0} ${Y(v)}H${x1}"/><text class="ax" text-anchor="end" x="${x0 - 6}" y="${Y(v) + 4}">${v}%</text>`;

    // Time labels on round local hours, as many as fit.
    const every = [2, 3, 4, 6, 12, 24].find((n) => ((x1 - x0) / this._hours) * n >= 64) || 24;
    let labels = '';
    for (let t = Math.ceil(from / 900) * 900; t < now; t += 900) {
      const local = this._hour(t);
      if (local % every !== 0 || this._hour(t - 1) === local) continue;
      const x = X(t);
      if (x < x0 + 14 || x > x1 - 14) continue;
      labels += `<text class="ax" text-anchor="middle" x="${x}" y="${H - 2}">${local === 0 ? this._time(t, { weekday: 'short' }) : `${local}:00`}</text>`;
    }
    const line = (s) => s.map((p, i) => `${i ? 'L' : 'M'}${X(p.t).toFixed(1)} ${Y(p.v).toFixed(1)}`).join('');
    const end = all[all.length - 1];
    svg.innerHTML = `<defs><linearGradient id="lg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--blue)" stop-opacity=".32"/><stop offset="1" stop-color="var(--blue)" stop-opacity=".02"/></linearGradient></defs>
      ${grid}${labels}
      ${segments.map((s) => `<path class="ar" fill="url(#lg)" d="${line(s)}L${X(s[s.length - 1].t).toFixed(1)} ${y1}L${X(s[0].t).toFixed(1)} ${y1}Z"/><path class="ln" pathLength="1" d="${line(s)}"/>`).join('')}
      <circle class="dot" cx="${X(end.t)}" cy="${Y(end.v)}" r="4.5"/><g class="cur"></g>`;
    if (animate || !this._charted) {
      this._charted = true;
      svg.classList.remove('new');
      svg.getBoundingClientRect();
      svg.classList.add('new');
      clearTimeout(this._drawing);
      this._drawing = setTimeout(() => svg.classList.remove('new'), 1700);
    }
    plot.setAttribute('aria-label', `Water level over the last ${this._hours} hours, lowest ${Math.round(low)}%, highest ${Math.round(high)}%, now ${Math.round(end.v)}%`);
    this._cursor();
  }

  _hour(t) {
    const { config = {} } = this._hass;
    return Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: config.time_zone }).format(t * 1000));
  }

  // The crosshair, and the value under it in the graph's header.
  _cursor() {
    const read = this.shadowRoot.querySelector('.read');
    const cur = this.shadowRoot.querySelector('.cur');
    const v = this._view;
    if (!v) { read.textContent = ''; return; }
    let hit = null;
    if (this._hover !== null && this._hover !== undefined) {
      const x = Math.max(v.x0, Math.min(v.x1, this._hover));
      const t = v.from + ((x - v.x0) / (v.x1 - v.x0)) * (v.now - v.from);
      for (const s of v.segments) {
        const i = s.findIndex((p) => p.t >= t);
        if (i < 0 || (i === 0 && s[0].t > t + 1)) continue;
        const a = s[Math.max(0, i - 1)];
        const b = s[i];
        hit = { t, x, v: a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t || 1) };
        break;
      }
    }
    if (!hit) {
      if (cur) cur.innerHTML = '';
      read.textContent = `Low ${Math.round(v.low)}% · High ${Math.round(v.high)}%`;
      return;
    }
    cur.innerHTML = `<path class="cross" d="M${hit.x} ${v.y0}V${v.y1}"/><circle class="dot" cx="${hit.x}" cy="${v.Y(hit.v)}" r="4.5"/>`;
    read.innerHTML = `<b>${Math.round(hit.v)}%</b> · ${fmt(litres(v.g, (hit.v / 100) * v.g.full))} litres · ${this._time(hit.t, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`;
  }

  _scale(g) { return Math.min(300 / (2 * g.radius), 312 / g.full); }

  _drawTank(g, start, stop) {
    const key = JSON.stringify([g, start, stop]);
    if (key === this._drawn) return;
    this._drawn = key;
    this._shown = undefined;
    const $ = (id) => this.shadowRoot.getElementById(id);
    const k = this._scale(g);
    const R = g.radius * k;
    const r = Math.max(14, radiusAt(g, g.full) * k);
    const bottom = TOP + g.full * k;
    const shoulder = bottom - g.cylinder * k;
    const neck = TOP - 10;
    const shape = `M${CX - r} ${neck}V${TOP}L${CX - R} ${shoulder}V${bottom}A${R} ${R * TILT} 0 0 0 ${CX + R} ${bottom}V${shoulder}L${CX + r} ${TOP}V${neck}`;
    const closed = `${shape}A${r} ${r * TILT} 0 0 0 ${CX - r} ${neck}Z`;
    for (const id of ['shapeClip', 'glass', 'shade']) $(id).setAttribute('d', closed);
    $('outline').setAttribute('d', `${closed}M${CX - r} ${neck}A${r} ${r * TILT} 0 0 1 ${CX + r} ${neck}M${CX - R} ${shoulder}A${R} ${R * TILT} 0 0 0 ${CX + R} ${shoulder}`);
    $('shine').setAttribute('d', `M${CX - R + 20} ${shoulder + 34}V${bottom - 36}`);
    const el = (id, a) => Object.entries(a).forEach(([n, v]) => $(id).setAttribute(n, v));
    el('floor', { cx: CX, cy: bottom, rx: R, ry: R * TILT });
    el('outPipe', { transform: `translate(${CX + R - 4} ${bottom - 14})` });
    let floor = -Infinity; // keeps the two labels apart when the levels are close
    const mark = (p, label) => {
      if (p === null) return '';
      const h = (p / 100) * g.full;
      const y = bottom - h * k;
      const ty = Math.max(y, floor);
      floor = ty + 38;
      const x = CX + radiusAt(g, h) * k;
      return `<path class="tick" d="M${x - 9} ${y}H${CX + R + 2}" stroke-dasharray="3 3"/><text class="lbl" x="${CX + R + 8}" y="${ty - 2}"><tspan>${label}</tspan><tspan x="${CX + R + 8}" dy="1.05em">${p}%</tspan></text>`;
    };
    $('ticks').innerHTML = mark(stop, 'Stop') + mark(start, 'Refill');
  }

  _moveTo(g, h) {
    if (this._target === h && this._shown !== undefined) return;
    this._target = h;
    cancelAnimationFrame(this._raf);
    const from = this._shown ?? 0;
    const still = document.hidden || matchMedia('(prefers-reduced-motion:reduce)').matches;
    if (still) { this._level(g, h); return; }
    const t0 = performance.now();
    const step = (t) => {
      const p = Math.min(1, Math.max(0, (t - t0) / 1400));
      this._level(g, from + (h - from) * (1 - (1 - p) ** 3));
      if (p < 1) this._raf = requestAnimationFrame(step);
    };
    this._level(g, from);
    this._raf = requestAnimationFrame(step);
  }

  _level(g, h) {
    this._shown = h;
    const $ = (id) => this.shadowRoot.getElementById(id);
    const k = this._scale(g);
    const y = TOP + (g.full - h) * k;
    const r = radiusAt(g, h) * k;
    const ry = r * TILT;
    const arc = `M${CX - r} ${y}A${r} ${ry} 0 0 0 ${CX + r} ${y}`;
    $('body').setAttribute('d', `${arc}L420 ${y + ry}V460H0V${y + ry}Z`);
    $('waterClip').setAttribute('d', `${arc}L420 ${y}V460H0V${y}Z`);
    $('dryClip').setAttribute('d', `${arc}L420 ${y}V0H0V${y}Z`);
    const set = (id, a) => Object.entries(a).forEach(([n, v]) => $(id).setAttribute(n, v));
    set('surface', { cx: CX, cy: y, rx: r, ry });
    set('surface2', { cx: CX - r * 0.12, cy: y - ry * 0.15, rx: r * 0.7, ry: ry * 0.55 });
    set('waves', { transform: `translate(0 ${y})` });
    set('sinks', { transform: `translate(0 ${Math.min(y + 70, 330)})` });
    set('stream', { y: 40, height: Math.max(0, y - 40) });
    set('streamDash', { y1: 40, y2: y });
    set('splash', { transform: `translate(${CX} ${y})` });
    set('bubbles', { transform: `translate(0 ${y + ry})` });
    $('body').parentNode.style.visibility = h > 0 || this._target > 0 ? '' : 'hidden';
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('water-dashboard-card')) {
  customElements.define('water-dashboard-card', WaterDashboardCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: 'water-dashboard-card', name: 'Water dashboard', description: 'Water tank, flow, pump and well at a glance' });
}
