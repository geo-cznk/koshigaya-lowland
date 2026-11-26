// 循環段彩図（10 m周期）を、国土地理院の標高タイル DEM5A から、ブラウザの中で描く。
//
// 元データ：国土地理院 標高タイル DEM5A（基盤地図情報 数値標高モデル 5 mメッシュ、PNG形式）
//   https://cyberjapandata.gsi.go.jp/xyz/dem5a_png/{z}/{x}/{y}.png （拡大率15まで）
//   画素の値 x = R×65536 + G×256 + B。x < 2^23 なら 標高 = x × 0.01 m、
//   x > 2^23 なら 標高 = (x − 2^24) × 0.01 m、x = 2^23 は欠測（データなし）。
//
// 描き方：
//   1. 標高（小数のまま）から、白黒の傾斜量図を作る（平坦地は白、傾斜角30°以上は黒）。
//   2. 標高0 mを基準に、10 m周期で色を繰り返す。0 m=マゼンタ、1/3周期=シアン、2/3周期=黄、10 m=マゼンタ。
//   3. 傾斜量図の上に、段彩の色を不透明度50％で重ねる（段彩の色だけが50％。地図上の村境やマーカーには影響しない）。
//   欠測の画素は透明にする。標高0 mは欠測ではなく、ふつうの標高として色を付ける。

const CYCLIC = {
  period: 10,                       // 色が一周する標高差（m）
  stops: [[255, 0, 255], [0, 255, 255], [255, 255, 0], [255, 0, 255]], // マゼンタ→シアン→黄→マゼンタ
  colorAlpha: 0.5,                  // 傾斜量図に重ねるときの、段彩の色の不透明度
  slopeBlackDeg: 30,                // この傾斜角以上で、傾斜量図は黒になる
  tileSize: 256,
  nativeZoom: 15,                   // DEM5A のタイルがある最大の拡大率
  tileUrl: 'https://cyberjapandata.gsi.go.jp/xyz/dem5a_png/{z}/{x}/{y}.png',
};

// 標高 h（m、小数のまま）から色を決める。標高0 mが共通の基準（位相0）
function cyclicColor(h, period) {
  const p = (((h % period) + period) % period) / period;   // 0以上1未満（負の標高も正しく折り返す）
  const x = p * 3;                                          // 3つの区間（マゼンタ→シアン→黄→マゼンタ）
  const i = Math.min(2, Math.floor(x));
  const f = x - i;
  const a = CYCLIC.stops[i];
  const b = CYCLIC.stops[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

// PNGの画素（RGBA）から、標高（m）の配列を作る。欠測は NaN
function decodeDem(rgba, size) {
  const h = new Float32Array(size * size);
  for (let i = 0; i < size * size; i++) {
    const v = rgba[4 * i] * 65536 + rgba[4 * i + 1] * 256 + rgba[4 * i + 2];
    if (v === 8388608) h[i] = NaN;                     // 2^23：欠測
    else h[i] = (v > 8388608 ? v - 16777216 : v) * 0.01; // 標高0 m（v=0）はここで 0 になり、欠測と区別される
  }
  return h;
}

// 画素1つ分の実距離（m）。ウェブメルカトルでは、緯度が高いほど1画素が短い
function pixelMeters(z, y) {
  const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / 2 ** z)));
  return 156543.03392804097 * Math.cos(lat) / 2 ** z;
}

// 中心のタイル（center）と、周囲8枚（neighbors['dx,dy']）から、1画素ぶん外側まで含めた配列を作る。
// タイルの境でも、隣のタイルの標高を使うので、傾斜に不自然な筋が出ない。
function padHeights(center, neighbors, size) {
  const w = size + 2;
  const out = new Float32Array(w * w).fill(NaN);
  const tileOf = (dx, dy) => (dx === 0 && dy === 0 ? center : neighbors[dx + ',' + dy]);
  for (let py = -1; py <= size; py++) {
    for (let px = -1; px <= size; px++) {
      const dx = px < 0 ? -1 : px >= size ? 1 : 0;
      const dy = py < 0 ? -1 : py >= size ? 1 : 0;
      const t = tileOf(dx, dy);
      if (!t) continue;
      out[(py + 1) * w + (px + 1)] = t[(py - dy * size) * size + (px - dx * size)];
    }
  }
  return out;
}

// 傾斜角（度）。3×3の画素から、Horn の方法で求める。隣が欠測なら、中心の標高で代用する
function slopeDeg(pad, size, x, y, res) {
  const w = size + 2;
  const e = pad[(y + 1) * w + (x + 1)];
  const g = (dx, dy) => {
    const v = pad[(y + 1 + dy) * w + (x + 1 + dx)];
    return Number.isNaN(v) ? e : v;
  };
  const dzdx = ((g(1, -1) + 2 * g(1, 0) + g(1, 1)) - (g(-1, -1) + 2 * g(-1, 0) + g(-1, 1))) / (8 * res);
  const dzdy = ((g(-1, 1) + 2 * g(0, 1) + g(1, 1)) - (g(-1, -1) + 2 * g(0, -1) + g(1, -1))) / (8 * res);
  return (Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI;
}

// 傾斜角から、白黒の濃淡（0〜255）を決める。0°で白、30°以上で黒。緩い傾斜でも濃淡が出るよう、平方根でつなぐ
const slopeGray = (deg) => 255 * (1 - Math.min(1, Math.sqrt(deg / CYCLIC.slopeBlackDeg)));

// 1枚のタイルを、RGBA（256×256）にする。欠測は透明
function renderCyclicTile(center, neighbors, z, y, size) {
  const pad = padHeights(center, neighbors, size);
  const res = pixelMeters(z, y);
  const out = new Uint8ClampedArray(size * size * 4);
  const a = CYCLIC.colorAlpha;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const h = center[py * size + px];
      const o = 4 * (py * size + px);
      if (Number.isNaN(h)) { out[o + 3] = 0; continue; }   // 欠測：透明
      const gray = slopeGray(slopeDeg(pad, size, px, py, res));
      const c = cyclicColor(h, CYCLIC.period);
      out[o] = a * c[0] + (1 - a) * gray;
      out[o + 1] = a * c[1] + (1 - a) * gray;
      out[o + 2] = a * c[2] + (1 - a) * gray;
      out[o + 3] = 255;
    }
  }
  return out;
}

// ---- ここから先は、ブラウザ（Leaflet・canvas）の中だけで動く部分 ----

const demCache = new Map(); // 取得して標高にしたタイル（鍵 z/x/y → 約束 Promise）。古いものから捨てる

function fetchDem(z, x, y) {
  const n = 2 ** z;
  if (y < 0 || y >= n) return Promise.resolve(null);
  x = ((x % n) + n) % n;
  const key = z + '/' + x + '/' + y;
  if (demCache.has(key)) return demCache.get(key);
  const p = new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous'; // 画素の値を読むために必要（地理院タイルは許可している）
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = CYCLIC.tileSize;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      resolve(decodeDem(ctx.getImageData(0, 0, CYCLIC.tileSize, CYCLIC.tileSize).data, CYCLIC.tileSize));
    };
    img.onerror = () => resolve(null); // タイルがない場所（海など）は、透明にする
    img.src = CYCLIC.tileUrl.replace('{z}', z).replace('{x}', x).replace('{y}', y);
  });
  demCache.set(key, p);
  if (demCache.size > 90) demCache.delete(demCache.keys().next().value);
  return p;
}

// Leaflet のタイルレイヤー。拡大率15のタイルから描き、それより拡大したときは Leaflet が引き伸ばす
function createCyclicDemLayer(def) {
  const Layer = L.GridLayer.extend({
    createTile(coords, done) {
      const size = CYCLIC.tileSize;
      const tile = document.createElement('canvas');
      tile.width = tile.height = size;
      const jobs = [];
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) jobs.push(fetchDem(coords.z, coords.x + dx, coords.y + dy));
      }
      Promise.all(jobs).then((tiles) => {
        const center = tiles[4];
        if (center) {
          const neighbors = {};
          let k = 0;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) neighbors[dx + ',' + dy] = tiles[k++];
          const rgba = renderCyclicTile(center, neighbors, coords.z, coords.y, size);
          tile.getContext('2d').putImageData(new ImageData(rgba, size, size), 0, 0);
        }
        done(null, tile);
      }).catch((err) => done(err, tile));
      return tile;
    },
  });
  return new Layer({
    tileSize: CYCLIC.tileSize,
    minZoom: def.minZoom,
    maxZoom: 18,
    maxNativeZoom: def.maxNativeZoom,
    attribution: def.attribution,
  });
}
