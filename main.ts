// Santa's reindeer, caught napping on Christmas Eve.
// A wordless picture drawn entirely from code: a tiny software rasterizer
// (supersampled 2x, then box-downsampled) plus a from-scratch PNG encoder.
// No dependencies, no network, fully deterministic (seeded RNG only).
//
// Output: $MAKEFUN_OUTPUT_DIR/entry.png, defaulting to /output/entry.png
// (1024x1024, well under 1 MiB).

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------- canvas ---
const W = 1024; // final image size
const SS = 2; // supersampling factor
const SW = W * SS;
const buf = new Uint8ClampedArray(SW * SW * 4);

type RGBA = [number, number, number, number];
const rgb = (hex: string, a = 1): RGBA => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
  Math.round(a * 255),
];

/** Source-over blend one supersampled pixel. Coordinates are in final px. */
function plot(x: number, y: number, c: RGBA): void {
  const ix = Math.round(x * SS);
  const iy = Math.round(y * SS);
  if (ix < 0 || iy < 0 || ix >= SW || iy >= SW) return;
  const i = (iy * SW + ix) * 4;
  const a = c[3] / 255;
  buf[i] = c[0] * a + buf[i] * (1 - a);
  buf[i + 1] = c[1] * a + buf[i + 1] * (1 - a);
  buf[i + 2] = c[2] * a + buf[i + 2] * (1 - a);
  buf[i + 3] = 255;
}

/** Fill every supersampled pixel in a bbox whose centre passes `inside`. */
function fill(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  c: RGBA,
  inside: (x: number, y: number) => boolean,
): void {
  const ix0 = Math.max(0, Math.floor(x0 * SS));
  const iy0 = Math.max(0, Math.floor(y0 * SS));
  const ix1 = Math.min(SW - 1, Math.ceil(x1 * SS));
  const iy1 = Math.min(SW - 1, Math.ceil(y1 * SS));
  const a = c[3] / 255;
  const ia = 1 - a;
  for (let iy = iy0; iy <= iy1; iy++) {
    const y = (iy + 0.5) / SS;
    let i = (iy * SW + ix0) * 4;
    for (let ix = ix0; ix <= ix1; ix++, i += 4) {
      if (!inside((ix + 0.5) / SS, y)) continue;
      buf[i] = c[0] * a + buf[i] * ia;
      buf[i + 1] = c[1] * a + buf[i + 1] * ia;
      buf[i + 2] = c[2] * a + buf[i + 2] * ia;
      buf[i + 3] = 255;
    }
  }
}

function rect(x: number, y: number, w: number, h: number, c: RGBA): void {
  fill(x, y, x + w, y + h, c, () => true);
}

/** Vertical multi-stop gradient over the whole canvas height band. */
function vGradient(y0: number, y1: number, stops: [number, string][]): void {
  const cols = stops.map(([t, h]) => [t, rgb(h)] as [number, RGBA]);
  for (let iy = Math.max(0, Math.floor(y0 * SS)); iy < Math.min(SW, y1 * SS); iy++) {
    const t = (iy / SS - y0) / (y1 - y0);
    let s = 0;
    while (s < cols.length - 2 && t > cols[s + 1][0]) s++;
    const [t0, c0] = cols[s];
    const [t1, c1] = cols[s + 1];
    const f = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
    const c: RGBA = [
      c0[0] + (c1[0] - c0[0]) * f,
      c0[1] + (c1[1] - c0[1]) * f,
      c0[2] + (c1[2] - c0[2]) * f,
      255,
    ];
    let i = iy * SW * 4;
    for (let ix = 0; ix < SW; ix++, i += 4) {
      buf[i] = c[0];
      buf[i + 1] = c[1];
      buf[i + 2] = c[2];
      buf[i + 3] = 255;
    }
  }
}

function circle(cx: number, cy: number, r: number, c: RGBA): void {
  // scanline spans: far cheaper than a bbox test for big soft discs
  const a = c[3] / 255;
  const ia = 1 - a;
  const iy0 = Math.max(0, Math.floor((cy - r) * SS));
  const iy1 = Math.min(SW - 1, Math.ceil((cy + r) * SS));
  for (let iy = iy0; iy <= iy1; iy++) {
    const dy = (iy + 0.5) / SS - cy;
    const dx = Math.sqrt(Math.max(0, r * r - dy * dy));
    const ix0 = Math.max(0, Math.round((cx - dx) * SS));
    const ix1 = Math.min(SW - 1, Math.round((cx + dx) * SS));
    let i = (iy * SW + ix0) * 4;
    for (let ix = ix0; ix <= ix1; ix++, i += 4) {
      buf[i] = c[0] * a + buf[i] * ia;
      buf[i + 1] = c[1] * a + buf[i + 1] * ia;
      buf[i + 2] = c[2] * a + buf[i + 2] * ia;
      buf[i + 3] = 255;
    }
  }
}

function ellipse(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rot: number,
  c: RGBA,
): void {
  const m = Math.max(rx, ry);
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  fill(cx - m, cy - m, cx + m, cy + m, c, (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    const u = (dx * cos + dy * sin) / rx;
    const v = (-dx * sin + dy * cos) / ry;
    return u * u + v * v <= 1;
  });
}

type Pt = [number, number];

function poly(pts: Pt[], c: RGBA): void {
  let x0 = 1e9;
  let y0 = 1e9;
  let x1 = -1e9;
  let y1 = -1e9;
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  fill(x0, y0, x1, y1, c, (x, y) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
    return inside;
  });
}

/** Thick round-capped segment. */
function capsule(x1: number, y1: number, x2: number, y2: number, w: number, c: RGBA): void {
  const r = w / 2;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy || 1;
  fill(
    Math.min(x1, x2) - r,
    Math.min(y1, y2) - r,
    Math.max(x1, x2) + r,
    Math.max(y1, y2) + r,
    c,
    (x, y) => {
      let t = ((x - x1) * dx + (y - y1) * dy) / len2;
      t = Math.min(1, Math.max(0, t));
      const px = x1 + t * dx - x;
      const py = y1 + t * dy - y;
      return px * px + py * py <= r * r;
    },
  );
}

function polyline(pts: Pt[], w: number, c: RGBA): void {
  for (let i = 0; i + 1 < pts.length; i++) {
    capsule(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], w, c);
  }
}

/** Sample a cubic bezier into points. */
function bez(p0: Pt, p1: Pt, p2: Pt, p3: Pt, n = 40): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    out.push([
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return out;
}

/** Stroke an arc (angles in radians, y down). */
function arc(
  cx: number,
  cy: number,
  r: number,
  a0: number,
  a1: number,
  w: number,
  c: RGBA,
): void {
  const pts: Pt[] = [];
  const n = Math.max(8, Math.round(Math.abs(a1 - a0) * r * 0.5));
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  polyline(pts, w, c);
}

/** Soft radial glow / shadow: concentric discs of fading alpha. */
function glow(cx: number, cy: number, r: number, hex: string, peak: number): void {
  // many faint discs whose alphas integrate to peak*(1-q)^1.5 at radius q,
  // so the falloff is smooth with no visible banding
  const steps = 72;
  for (let i = steps; i >= 1; i--) {
    const f = i / steps;
    circle(cx, cy, r * f, rgb(hex, (peak * 1.5 * Math.sqrt(1 - f + 1 / steps)) / steps));
  }
}

function softEllipse(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rot: number,
  hex: string,
  peak: number,
): void {
  const steps = 40;
  for (let i = steps; i >= 1; i--) {
    const f = 0.45 + (0.55 * i) / steps;
    ellipse(cx, cy, rx * f, ry * f, rot, rgb(hex, (peak * 1.6 * (1 - f + 0.12)) / steps));
  }
}

/** Deterministic RNG so every run paints the identical picture. */
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------- PNG ---
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** Box-downsample the supersampled buffer and encode a truecolour PNG. */
function encodePng(): Uint8Array {
  const raw = new Uint8Array(W * (1 + W * 3));
  let p = 0;
  for (let y = 0; y < W; y++) {
    raw[p++] = 0; // filter: none
    for (let x = 0; x < W; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < SS; dy++) {
        let i = ((y * SS + dy) * SW + x * SS) * 4;
        for (let dx = 0; dx < SS; dx++, i += 4) {
          r += buf[i];
          g += buf[i + 1];
          b += buf[i + 2];
        }
      }
      const n = SS * SS;
      raw[p++] = Math.round(r / n);
      raw[p++] = Math.round(g / n);
      raw[p++] = Math.round(b / n);
    }
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, W);
  view.setUint32(4, W);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((s, part) => s + part.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    png.set(part, off);
    off += part.length;
  }
  return png;
}

// ----------------------------------------------------------------- scene ---
const INK = "#3b2413"; // warm dark outline
const BROWN = "#8a5a33";
const BROWN_D = "#6f4525";
const CREAM = "#eed3ac";
const RED = "#c1272d";
const RED_D = "#8c1d22";
const GOLD = "#f2b33d";
const PINE = "#17603a";
const PINE_D = "#0e4529";

function star(cx: number, cy: number, r: number, c: RGBA): void {
  const pts: Pt[] = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rad = i % 2 === 0 ? r : r * 0.45;
    pts.push([cx + Math.cos(a) * rad, cy + Math.sin(a) * rad]);
  }
  poly(pts, c);
}

/** A wrapped gift box with ribbon cross and bow. */
function gift(
  x: number,
  y: number,
  w: number,
  h: number,
  box: string,
  ribbon: string,
): void {
  rect(x, y, w, h, rgb(box));
  rect(x, y, w, 10, rgb(box, 0.55)); // lid shading band (darkened below)
  rect(x, y, w, 10, rgb("#000000", 0.18));
  rect(x + w / 2 - 9, y, 18, h, rgb(ribbon));
  rect(x, y + h / 2 - 8, w, 16, rgb(ribbon));
  ellipse(x + w / 2 - 20, y - 8, 22, 11, -0.5, rgb(ribbon));
  ellipse(x + w / 2 + 20, y - 8, 22, 11, 0.5, rgb(ribbon));
  circle(x + w / 2, y - 4, 9, rgb(ribbon));
  polyline(
    [
      [x, y],
      [x + w, y],
      [x + w, y + h],
      [x, y + h],
      [x, y],
    ],
    5,
    rgb(INK, 0.35),
  );
}

/** A gold harness bell with a slit and highlight. */
function bell(cx: number, cy: number, r: number): void {
  circle(cx, cy, r, rgb(GOLD));
  arc(cx, cy, r - 1, Math.PI * 0.15, Math.PI * 0.85, 3, rgb("#b97a1a"));
  capsule(cx - r * 0.55, cy + r * 0.45, cx + r * 0.55, cy + r * 0.45, 3.5, rgb("#8a5a10"));
  circle(cx - r * 0.35, cy - r * 0.4, r * 0.28, rgb("#fff3cf", 0.9));
}

function drawSkyAndGround(rand: () => number): void {
  vGradient(0, 1024, [
    [0, "#081633"],
    [0.42, "#123a63"],
    [0.68, "#2c6391"],
    [0.78, "#7fb2cf"],
    [1, "#dceef8"],
  ]);
  // stars
  for (let i = 0; i < 190; i++) {
    const x = rand() * 1024;
    const y = rand() * 600;
    const r = 0.8 + rand() * 1.9;
    circle(x, y, r, rgb("#ffffff", 0.35 + rand() * 0.6));
    if (rand() < 0.06) {
      capsule(x - 7, y, x + 7, y, 1.6, rgb("#ffffff", 0.5));
      capsule(x, y - 7, x, y + 7, 1.6, rgb("#ffffff", 0.5));
    }
  }
  // moon with halo and craters
  glow(845, 148, 240, "#ffe9a8", 0.5);
  circle(845, 148, 82, rgb("#f8e7b4"));
  circle(818, 122, 15, rgb("#ecd28f", 0.8));
  circle(872, 178, 11, rgb("#ecd28f", 0.8));
  circle(852, 108, 8, rgb("#ecd28f", 0.7));
  arc(845, 148, 82, Math.PI * 0.55, Math.PI * 1.25, 5, rgb("#e5c87e", 0.8));

  // far hills + pine silhouettes
  poly(
    [
      [0, 700],
      [180, 648],
      [420, 688],
      [650, 640],
      [860, 680],
      [1024, 650],
      [1024, 1024],
      [0, 1024],
    ],
    rgb("#173d5e"),
  );
  for (let i = 0; i < 26; i++) {
    const x = 20 + i * 40 + rand() * 18;
    const h = 42 + rand() * 46;
    const base = 706 + rand() * 22;
    poly(
      [
        [x, base - h],
        [x - h * 0.3, base],
        [x + h * 0.3, base],
      ],
      rgb("#0f2c47", 0.9),
    );
  }
  // snow field
  const edge = bez([0, 748], [300, 700], [700, 742], [1024, 716], 48);
  poly([...edge, [1024, 1024], [0, 1024]], rgb("#e9f3fb"));
  softEllipse(300, 920, 420, 90, 0, "#bcd9ee", 0.5);
  softEllipse(820, 880, 360, 80, 0, "#c7e0f2", 0.45);
  softEllipse(560, 790, 480, 60, 0, "#ffffff", 0.55);
  // sparkles on the snow
  for (let i = 0; i < 90; i++) {
    circle(rand() * 1024, 760 + rand() * 250, 1 + rand() * 1.8, rgb("#ffffff", 0.7));
  }
}

/** Festoon of coloured bulbs sagging across the sky. */
function drawFestoon(): void {
  const wire = bez([196, 318], [400, 430], [580, 430], [752, 492], 60);
  polyline(wire, 3, rgb("#0a1f38", 0.85));
  const cols = ["#ff5a4e", "#ffc53d", "#3ddc84", "#4ea8ff", "#ff8ac2"];
  for (let i = 2; i < wire.length - 2; i += 4) {
    const [x, y] = wire[i];
    const c = cols[(i / 4) % cols.length | 0];
    glow(x, y + 12, 26, c, 0.55);
    capsule(x, y, x, y + 7, 4, rgb("#22303f"));
    circle(x, y + 14, 7.5, rgb(c));
    circle(x - 2.5, y + 11, 2.4, rgb("#ffffff", 0.9));
  }
}

function drawTree(rand: () => number): void {
  rect(96, 700, 30, 70, rgb("#5b3a1e"));
  const layers: [number, number, number][] = [
    // apexY, halfWidth, baseY
    [238, 92, 452],
    [348, 118, 586],
    [466, 142, 734],
  ];
  for (const [apex, half, base] of layers) {
    poly(
      [
        [111, apex - 6],
        [111 - half - 7, base + 6],
        [111 + half + 7, base + 6],
      ],
      rgb(PINE_D),
    );
    poly(
      [
        [111, apex],
        [111 - half, base],
        [111 + half, base],
      ],
      rgb(PINE),
    );
    // snowy bough edges
    arc(111 - half * 0.42, base - 30, half * 0.42, Math.PI * 0.25, Math.PI * 0.7, 7, rgb("#eaf5fc", 0.55));
    arc(111 + half * 0.42, base - 30, half * 0.42, Math.PI * 0.3, Math.PI * 0.75, 7, rgb("#eaf5fc", 0.55));
  }
  glow(111, 214, 74, "#ffd76a", 0.65);
  star(111, 212, 30, rgb(GOLD));
  // ornaments
  const cols = ["#e23b3b", GOLD, "#2ec4b6", "#ff8ac2", "#4ea8ff"];
  for (let i = 0; i < 34; i++) {
    const y = 300 + rand() * 420;
    const halfAtY = 30 + ((y - 238) / 496) * 105;
    const x = 111 + (rand() * 2 - 1) * halfAtY * 0.82;
    const c = cols[i % cols.length];
    circle(x, y, 8, rgb(c));
    circle(x - 2.5, y - 2.5, 2.6, rgb("#ffffff", 0.9));
  }
  // garland swags
  for (const [y, half] of [
    [420, 78],
    [552, 102],
    [688, 126],
  ] as [number, number][]) {
    const swag = bez([111 - half, y - 34], [111 - half * 0.3, y + 26], [111 + half * 0.3, y + 26], [111 + half, y - 34], 36);
    polyline(swag, 5, rgb(GOLD, 0.9));
  }
}

function drawSleigh(): void {
  softEllipse(862, 772, 185, 30, 0, "#9fc3de", 0.8);
  // runners + struts
  polyline(bez([726, 724], [800, 756], [940, 756], [990, 726], 40), 11, rgb("#7a4a12"));
  polyline(bez([726, 724], [700, 700], [706, 668], [738, 660], 24), 11, rgb("#7a4a12"));
  capsule(792, 706, 786, 744, 10, rgb("#7a4a12"));
  capsule(920, 700, 926, 742, 10, rgb("#7a4a12"));
  // sack of gifts behind the seat
  ellipse(908, 556, 92, 84, 0.1, rgb("#14532d"));
  ellipse(908, 556, 85, 77, 0.1, rgb("#1b6e3e"));
  gift(830, 438, 70, 58, "#7c3aed", GOLD);
  gift(914, 424, 60, 52, "#0ea5b7", "#ffffff");
  // candy cane poking out of the sack
  polyline(bez([972, 500], [976, 430], [942, 404], [914, 424], 30), 19, rgb("#ffffff"));
  for (const [x, y] of [
    [973, 474],
    [971, 440],
    [952, 414],
    [928, 412],
  ] as Pt[]) {
    capsule(x - 9, y + 5, x + 9, y - 5, 9, rgb(RED));
  }
  // sack neck + tie
  poly(
    [
      [868, 486],
      [894, 444],
      [922, 444],
      [944, 488],
      [906, 508],
    ],
    rgb("#1b6e3e"),
  );
  capsule(874, 494, 938, 494, 13, rgb(GOLD));
  // body: curved hull, high curled back on the right
  const hull: Pt[] = [
    ...bez([748, 612], [820, 578], [930, 578], [972, 600], 24),
    ...bez([972, 600], [1000, 560], [992, 512], [958, 500], 20),
    ...bez([958, 500], [984, 560], [978, 660], [936, 700], 20),
    ...bez([936, 700], [850, 728], [776, 716], [752, 676], 20),
    ...bez([752, 676], [736, 644], [738, 626], [748, 612], 12),
  ];
  poly(hull, rgb(RED_D));
  const inner = hull.map(([x, y]) => [862 + (x - 862) * 0.955, 618 + (y - 618) * 0.93] as Pt);
  poly(inner, rgb(RED));
  // gold trim along the top edge + scroll
  polyline(bez([752, 614], [830, 580], [928, 580], [968, 602], 30), 9, rgb(GOLD));
  arc(962, 548, 26, Math.PI * 0.9, Math.PI * 2.5, 9, rgb(GOLD));
  // side medallion: holly sprig (leaves + berries, no letters)
  ellipse(862, 652, 34, 15, -0.6, rgb(PINE));
  ellipse(862, 652, 34, 15, 0.6, rgb(PINE));
  circle(850, 640, 10, rgb("#e23b3b"));
  circle(874, 640, 10, rgb("#e23b3b"));
  circle(862, 658, 10, rgb("#e23b3b"));
  // lantern hanging from the sleigh's curled back, still lit for departure
  capsule(958, 512, 958, 540, 6, rgb("#5b3a1e"));
  glow(958, 582, 120, "#ffb84d", 0.7);
  rect(936, 540, 44, 54, rgb("#3a2a16"));
  rect(942, 547, 32, 40, rgb("#ffd98a"));
  ellipse(958, 568, 9, 14, 0, rgb("#fff6d8"));
  poly(
    [
      [930, 540],
      [958, 516],
      [986, 540],
    ],
    rgb("#3a2a16"),
  );
}

/** The unhooked lead strap snaking through the snow, bells and all. */
function drawLooseStrap(): void {
  const strap: Pt[] = [
    ...bez([758, 668], [800, 770], [872, 812], [806, 862], 36),
    ...bez([806, 862], [716, 908], [612, 862], [540, 896], 36).slice(1),
  ];
  polyline(strap, 21, rgb(RED_D));
  polyline(strap, 15, rgb(RED));
  for (let i = 8; i < strap.length - 4; i += 10) {
    bell(strap[i][0], strap[i][1] + 13, 12);
  }
  // brass clip ring at the loose end, hooked on nothing
  arc(520, 900, 17, 0, Math.PI * 2, 8, rgb(GOLD));
  capsule(540, 896, 524, 892, 9, rgb(GOLD));
}

function drawSanta(): void {
  softEllipse(700, 762, 92, 20, 0, "#9fc3de", 0.85);
  // legs + boots (right boot lifted mid tap)
  capsule(678, 668, 672, 738, 40, rgb(RED_D));
  capsule(726, 668, 756, 738, 40, rgb(RED_D));
  ellipse(664, 750, 34, 15, 0, rgb("#241a12")); // planted boot
  ellipse(778, 752, 36, 15, -0.4, rgb("#241a12")); // tapping boot, toe up
  arc(806, 722, 24, Math.PI * 1.2, Math.PI * 1.7, 5, rgb("#5b7d99", 0.85));
  arc(820, 708, 32, Math.PI * 1.2, Math.PI * 1.65, 5, rgb("#5b7d99", 0.65));
  // coat
  ellipse(702, 606, 70, 102, 0, rgb(RED_D));
  ellipse(702, 602, 63, 96, 0, rgb(RED));
  capsule(702, 520, 702, 690, 20, rgb("#ffffff")); // fur front
  rect(640, 614, 124, 30, rgb("#241a12")); // belt
  rect(684, 618, 36, 22, rgb(GOLD));
  rect(693, 623, 18, 12, rgb("#241a12"));
  arc(702, 688, 58, Math.PI * 0.08, Math.PI * 0.92, 17, rgb("#ffffff")); // fur hem
  // left arm: fist on hip
  polyline(
    [
      [652, 548],
      [610, 598],
      [646, 642],
    ],
    38,
    rgb(RED),
  );
  circle(648, 644, 17, rgb("#f2b98a"));
  // right arm raised, dangling a pocket watch in front of the sack
  polyline(
    [
      [754, 548],
      [798, 504],
      [814, 464],
    ],
    38,
    rgb(RED),
  );
  circle(816, 460, 17, rgb("#f2b98a")); // mitten hand
  polyline(bez([816, 466], [830, 492], [828, 504], [824, 518], 16), 4, rgb(GOLD));
  circle(824, 550, 31, rgb(GOLD)); // watch case
  circle(824, 550, 24, rgb("#fffaf0"));
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    circle(824 + Math.cos(a) * 18, 550 + Math.sin(a) * 18, 2.6, rgb("#8a6a2a"));
  }
  capsule(824, 550, 824, 534, 5, rgb("#333333")); // minute hand: straight up
  capsule(824, 550, 836, 556, 5, rgb("#333333")); // hour hand
  circle(824, 550, 4, rgb(GOLD));
  circle(824, 515, 7, rgb(GOLD)); // crown
  // head, beard, face
  ellipse(702, 528, 52, 58, 0, rgb("#f4f6f8")); // beard mass
  circle(702, 472, 44, rgb("#f2b98a")); // face
  ellipse(702, 512, 40, 34, 0, rgb("#ffffff")); // beard front
  ellipse(684, 496, 20, 10, 0.35, rgb("#ffffff")); // moustache
  ellipse(720, 496, 20, 10, -0.35, rgb("#ffffff"));
  circle(702, 488, 11, rgb("#e89a6a")); // nose
  circle(686, 470, 5.5, rgb("#241a12")); // eyes, glancing left at the reindeer
  circle(716, 470, 5.5, rgb("#241a12"));
  capsule(672, 452, 694, 458, 8, rgb("#ffffff")); // raised, exasperated brows
  capsule(732, 452, 710, 458, 8, rgb("#ffffff"));
  circle(668, 486, 10, rgb("#f0987a", 0.75)); // cheeks
  circle(736, 486, 10, rgb("#f0987a", 0.75));
  // hat flopping to the right
  poly(
    [
      [662, 448],
      [668, 402],
      [690, 378],
      [728, 370],
      [764, 388],
      [788, 420],
      [742, 446],
    ],
    rgb(RED),
  );
  ellipse(702, 446, 50, 16, -0.04, rgb("#ffffff")); // brim
  circle(788, 428, 19, rgb("#ffffff")); // pom-pom
}

function antler(base: Pt, tip: Pt, bend: Pt, colour: string): void {
  const beam = bez(base, bend, [tip[0] + 26, tip[1] + 70], tip, 28);
  for (let i = 0; i + 1 < beam.length; i++) {
    const w = 17 - (10 * i) / beam.length;
    capsule(beam[i][0], beam[i][1], beam[i + 1][0], beam[i + 1][1], w, rgb(colour));
  }
  // tines branching off the beam
  const tines: [number, Pt][] = [
    [0.22, [-58, -34]],
    [0.48, [-52, -52]],
    [0.72, [-34, -58]],
    [0.4, [30, -64]],
  ];
  for (const [t, [dx, dy]] of tines) {
    const [x, y] = beam[Math.floor(t * (beam.length - 1))];
    const mid: Pt = [x + dx * 0.55, y + dy * 0.6];
    capsule(x, y, mid[0], mid[1], 10, rgb(colour));
    capsule(mid[0], mid[1], x + dx, y + dy, 7, rgb(colour));
  }
}

function drawReindeer(): void {
  softEllipse(378, 852, 272, 40, 0, "#9fc3de", 0.9);
  // far antler + far ear (behind the head)
  antler([618, 572], [592, 418], [640, 492], "#5d3a1e");
  ellipse(646, 590, 36, 16, 0.55, rgb(BROWN_D));
  ellipse(646, 590, 22, 9, 0.55, rgb("#d98a7a"));

  // tail puff
  ellipse(146, 696, 40, 30, -0.5, rgb(CREAM));
  // curled body
  ellipse(368, 728, 242, 134, -0.05, rgb(INK));
  ellipse(368, 724, 234, 127, -0.05, rgb(BROWN));
  circle(258, 716, 108, rgb("#7c4f2a")); // haunch
  arc(258, 716, 108, Math.PI * 0.6, Math.PI * 1.45, 7, rgb(BROWN_D, 0.8));
  ellipse(398, 772, 168, 74, -0.04, rgb(CREAM, 0.95)); // belly
  ellipse(330, 648, 150, 42, -0.05, rgb("#b07c46", 0.5)); // moonlit back sheen
  for (const [x, y, r] of [
    [300, 668, 13],
    [372, 646, 10],
    [440, 664, 12],
    [258, 700, 9],
  ] as [number, number, number][]) {
    ellipse(x, y, r, r * 0.62, -0.2, rgb(CREAM, 0.4)); // faint fawn spots
  }
  // folded legs with dark hooves
  capsule(214, 800, 332, 836, 56, rgb(INK));
  capsule(214, 798, 332, 834, 47, rgb(BROWN_D));
  ellipse(352, 838, 30, 19, 0.15, rgb("#3a2a1c"));
  capsule(486, 796, 606, 822, 54, rgb(INK));
  capsule(486, 794, 606, 820, 45, rgb(BROWN));
  ellipse(626, 824, 30, 19, 0.1, rgb("#3a2a1c"));
  capsule(540, 768, 640, 788, 44, rgb(BROWN_D)); // second front leg, tucked under chin
  ellipse(656, 790, 27, 17, 0.1, rgb("#3a2a1c"));

  // neck + head resting low, tilted in sleep
  capsule(498, 692, 578, 652, 108, rgb(INK));
  capsule(498, 690, 578, 650, 98, rgb(BROWN));
  ellipse(604, 642, 92, 76, 0.32, rgb(INK));
  ellipse(604, 640, 85, 69, 0.32, rgb(BROWN));
  // near antler
  antler([566, 578], [478, 432], [512, 500], "#6b4423");
  // Santa hat slipped over the near antler, dangling
  poly(
    [
      [438, 486],
      [414, 548],
      [428, 612],
      [484, 566],
      [494, 500],
      [466, 476],
    ],
    rgb(RED),
  );
  ellipse(466, 486, 35, 14, 0.42, rgb("#ffffff"));
  circle(432, 618, 17, rgb("#ffffff"));
  // flopped ear
  ellipse(536, 606, 40, 18, -0.85, rgb(BROWN_D));
  ellipse(536, 606, 25, 10, -0.85, rgb("#d98a7a"));
  // muzzle + glowing red nose
  ellipse(672, 688, 56, 42, 0.32, rgb("#d9a066"));
  ellipse(660, 672, 34, 24, 0.32, rgb("#e7b57e"));
  glow(716, 706, 58, "#ff4a3d", 0.45);
  circle(716, 706, 25, rgb("#d92323"));
  circle(707, 697, 8, rgb("#ffb3a7", 0.95));
  arc(672, 714, 22, Math.PI * 0.15, Math.PI * 0.7, 5, rgb(INK, 0.75)); // contented mouth
  // closed eye: a happy downward curve, plus relaxed brow
  arc(618, 626, 21, Math.PI * 0.12, Math.PI * 0.88, 8, rgb(INK));
  arc(618, 600, 24, Math.PI * 1.15, Math.PI * 1.75, 6, rgb(BROWN_D));
  circle(644, 664, 17, rgb("#f0987a", 0.55)); // blush

  // harness, half on: collar of bells around the neck...
  const collar = bez([502, 622], [548, 676], [616, 694], [664, 664], 28);
  polyline(collar, 27, rgb(RED_D));
  polyline(collar, 20, rgb(RED));
  for (let i = 3; i < collar.length - 2; i += 5) {
    bell(collar[i][0], collar[i][1] + 14, 13);
  }
  // ...a chest strap buckled on one side...
  polyline(
    [
      [548, 652],
      [512, 736],
      [492, 806],
    ],
    30,
    rgb(RED_D),
  );
  polyline(
    [
      [548, 652],
      [512, 736],
      [492, 806],
    ],
    22,
    rgb(RED),
  );
  bell(520, 720, 14);
  bell(502, 778, 14);
  poly(
    [
      [532, 668],
      [566, 680],
      [556, 712],
      [522, 700],
    ],
    rgb(GOLD),
  ); // buckle
  // ...and the other strap end dangling unbuckled from the buckle
  const loose = bez([544, 700], [586, 736], [584, 782], [552, 802], 24);
  polyline(loose, 19, rgb(RED_D));
  polyline(loose, 13, rgb(RED));
  bell(548, 814, 13);
}

function drawForeground(rand: () => number): void {
  // more presents spilling around the sleeper
  gift(150, 838, 104, 80, RED, "#ffffff");
  gift(272, 872, 82, 62, "#7c3aed", GOLD);
  gift(66, 756, 76, 58, "#0ea5b7", RED);
  // alarm clock, snoozed and half-buried in the snow (hands only, no numerals)
  ellipse(452, 918, 62, 20, 0, rgb("#cfe4f4"));
  circle(452, 884, 46, rgb(RED_D));
  circle(452, 884, 39, rgb("#fffaf0"));
  ellipse(420, 842, 20, 13, -0.6, rgb(GOLD)); // bells
  ellipse(484, 842, 20, 13, 0.6, rgb(GOLD));
  capsule(452, 884, 452, 858, 6, rgb("#333333"));
  capsule(452, 884, 470, 892, 6, rgb("#333333"));
  circle(452, 884, 5, rgb(RED));
  ellipse(452, 920, 58, 18, 0, rgb("#e9f3fb")); // snow drift over its feet
  // sleep bubbles drifting up from the red nose (no letters, just bubbles)
  const bubbles: [number, number, number][] = [
    [702, 652, 13],
    [676, 590, 17],
    [644, 518, 23],
  ];
  for (const [x, y, r] of bubbles) {
    circle(x, y, r, rgb("#ffffff", 0.2));
    arc(x, y, r - 2, Math.PI * 0.9, Math.PI * 1.7, 4, rgb("#ffffff", 0.9));
    circle(x - r * 0.35, y - r * 0.4, r * 0.22, rgb("#ffffff", 0.95));
  }
  // falling snow
  for (let i = 0; i < 150; i++) {
    const x = rand() * 1024;
    const y = rand() * 1024;
    circle(x, y, 1.4 + rand() * 3.2, rgb("#ffffff", 0.35 + rand() * 0.55));
  }
  // gentle vignette to hold the corners
  glow(0, 0, 520, "#04101f", 0.22);
  glow(1024, 0, 520, "#04101f", 0.16);
  glow(0, 1024, 460, "#274b66", 0.16);
  glow(1024, 1024, 460, "#274b66", 0.16);
}

function main(): void {
  const rand = mulberry32(20261220);
  drawSkyAndGround(rand);
  drawFestoon();
  drawTree(rand);
  drawSleigh();
  drawLooseStrap();
  drawSanta();
  gift(556, 722, 178, 106, "#0f766e", GOLD); // pillow gift, chin rests on its lid
  drawReindeer();
  drawForeground(rand);

  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "entry.png"), encodePng());
}

main();
