// 沖積低地の集落と村境を読む：左右2枚の地図で資料を見比べ、出典をコピーする
// 資料の一覧は data/layers.json、地形分類のコード表は data/landform_codes.json にある。

// ===== 準備：状態（いま何を選んでいるか）をまとめて持つ =====
const state = {
  config: null,        // layers.json の中身
  codes: null,         // landform_codes.json の中身
  layerById: {},       // id → 資料の定義
  current: { left: null, right: null }, // 左右で選んでいる資料の id
  baseMultiply: { left: false, right: false }, // ベースマップを、資料の上に乗算で重ねるか（左右別）
  base: { left: 'none', right: 'none' },  // 左右のベースマップ（'std'＝標準地図、'pale'＝淡色地図、'none'＝なし）
  opacity: { left: 100, right: 100 },     // 左右の資料の不透明度（%）。ベースマップ・村境・絵図とは別の設定
  point: null,         // 選んだ地点 { lat, lng }
  vector: { status: 'none', items: [], url: '', message: '' }, // 地形分類ベクトルの結果
  records: {},         // 利用者が書いた個別写真の記録（資料 id ごと）
  villages: null,      // 旧村境の GeoJSON（data/villages_koshigaya.geojson）
  villageVisible: false, // 村境は、最初は非表示（チェック、または候補の選択で表示する）
  villagesLoading: null, // 村境データを読み込み中の Promise（読み込みは、初めて必要になったときに1回だけ）
  transparency: 20,    // 村境の透過率（%）
  segmentId: null,     // 選んだ村境の区間 id（背景を替えても保つ）
  reads: {},           // 利用者の読み取り：reads[区間id][資料id] = { overlap, lineType, legend, text }
  interp: {},          // 利用者の解釈：interp[区間id] = 文章
  picks: [],           // 見比べやすい区間の候補（data/segments.json）
  hold: false,         // 「押している間だけ線を隠す」ボタンを押している間は true
  pointNotes: [],      // 選択地点のメモ：{ lat, lng, left, right, position, text }（地点と資料の組み合わせごと）
  legacy: null,        // 以前の形式で保存されたメモ { position, text }（地点・資料の記録なし）
};
let notesLoaded = false; // 保存内容を読み込む前に、空の内容で上書きしないための印
const villageLayers = {};   // 左右の村境の線（クリックできる）
const highlightLayers = {}; // 左右の、選んだ区間の強調表示

const sides = ['left', 'right'];
const maps = {};        // 左右の Leaflet 地図
const resourceLayers = {}; // 左右で今表示している資料のタイルレイヤー
const baseLayers = {};     // 左右で今表示しているベースマップのタイルレイヤー
const tileNotice = { left: '', right: '' }; // 配信元の停止が疑われるときの知らせ
const markers = {};     // 左右の選択地点マーカー
let syncing = false;    // 左右の同期中は true（無限ループを防ぐ）
let vectorToken = 0;    // 古い問い合わせの結果を捨てるための番号

// HTML に文字を入れるとき、記号を無害な文字に直す
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// 表示用の資料名。名前に年代が含まれる資料は、年代をもう一度出さない
function layerLabel(def) {
  if (!def.period) return def.name; // 年代のない資料（循環段彩図）は、名前だけ
  const base = def.period.split('（')[0];
  return def.name.includes(base) ? def.name : `${def.name}（${base}）`;
}
const link = (l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`;

// ===== 1. 地図を作る =====
// 重なりの順（下から）：ベースマップ(210) → 資料(220) → 絵図(300) → 村境の線(400) → 地点の目印(600)
function createMap(side) {
  const s = state.config.start;
  const map = L.map('map-' + side, { minZoom: 8, maxZoom: 18 }).setView([s.lat, s.lng], s.zoom);
  map.createPane('basemap').style.zIndex = 210;
  map.createPane('resource').style.zIndex = 220;
  maps[side] = map;
  map.on('zoomend', () => updateZoomStatus(side));
  map.on('click', (e) => selectPoint(e.latlng.lat, e.latlng.lng));
}

// タイルレイヤーを作る（資料・ベースマップ共通）。pane で、重なる順を決める
function makeTileLayer(d, pane, opacity) {
  const layer = d.renderer === 'cyclic' ? createCyclicDemLayer(d) : L.tileLayer(d.url, {
    tms: !!d.tms,                 // 今昔マップは y が南から数える方式（TMS）
    minZoom: d.minZoom,           // これより遠い拡大率では表示しない
    maxZoom: 18,
    maxNativeZoom: d.maxNativeZoom, // 元のタイルがあるのはここまで。それ以上は拡大して表示
    attribution: d.attribution,
    // 配信元の負荷を抑える資料：動かし終わってから読み込み、画面の外のタイルは先読みしない
    ...(d.lightLoad ? { updateWhenIdle: true, updateWhenZooming: false, keepBuffer: 1 } : {}),
  });
  layer.options.pane = pane;
  layer.setOpacity(opacity);
  return layer;
}

// 配信元が止まっていないかを見張る：タイルが1枚も取れないまま、取得の失敗が続いたら知らせる
function watchTileErrors(side, layer, def) {
  let ok = 0, ng = 0;
  layer.on('tileload', () => { ok++; if (tileNotice[side]) { tileNotice[side] = ''; updateZoomStatus(side); } });
  layer.on('tileerror', () => {
    ng++;
    if (ok === 0 && ng >= 6 && !tileNotice[side]) {
      tileNotice[side] = `「${def.name}」のタイルを取得できません。配信元が停止している、または通信できない可能性があります（配信元は予告なく停止することがあると案内しています）。配信仕様や利用条件のリンクで確認してください。`;
      updateZoomStatus(side);
    }
  });
}

// 資料を切り替える（ベースマップ・不透明度・村境・絵図には触れない）
function setLayer(side, id) {
  const def = state.layerById[id];
  if (resourceLayers[side]) maps[side].removeLayer(resourceLayers[side]);
  tileNotice[side] = '';

  state.current[side] = id;
  // 地形分類図は、標準地図に重ねて使う前提の資料。ベースマップが「なし」のときだけ、標準地図を選ぶ（二重には重ねない）
  if (def.suggestBase && state.base[side] === 'none') setBase(side, def.suggestBase, true);
  state.opacity[side] = def.defaultOpacity ?? 100;
  syncLayerControls(side);

  const main = makeTileLayer(def, 'resource', state.opacity[side] / 100);
  if (def.watchTileErrors) watchTileErrors(side, main, def);
  main.addTo(maps[side]);
  resourceLayers[side] = main;

  updateLegend(side, def);
  updateZoomStatus(side);
  renderInfo(side);
  renderRasterOrigin();
  renderVector(); // 背景ラスタとの関係の表示が変わる
  if (state.villages) renderSegment(); // 読み取り欄は、いま表示中の資料ごとに出す
  renderPointMemo();                   // 地点メモは、いま比較している資料の組み合わせの記録に切り替える
  updatePreview();
}

// ベースマップを切り替える（資料・不透明度には触れない）
function setBase(side, baseId, quiet) {
  if (baseLayers[side]) { maps[side].removeLayer(baseLayers[side]); baseLayers[side] = null; }
  state.base[side] = baseId;
  if (baseId !== 'none') {
    const layer = makeTileLayer(state.layerById[baseId], 'basemap', 1);
    layer.addTo(maps[side]);
    baseLayers[side] = layer;
  }
  applyBaseBlend(side);
  syncLayerControls(side);
  if (!quiet) { renderCompare(); updatePreview(); }
}

// 乗算のとき、ベースマップの層を資料の上（230）に移して、乗算で合成する。ふだんは資料の下（210）
function applyBaseBlend(side) {
  const pane = maps[side].getPane('basemap');
  const on = state.baseMultiply[side] && state.base[side] !== 'none';
  pane.style.zIndex = on ? 230 : 210;
  pane.style.mixBlendMode = on ? 'multiply' : '';
}


function setOpacity(side, pct) {
  state.opacity[side] = pct;
  if (resourceLayers[side]) resourceLayers[side].setOpacity(pct / 100);
  syncLayerControls(side);
  renderCompare();
  updatePreview();
}

// 操作欄の表示を、状態に合わせる
function syncLayerControls(side) {
  const set = (id, fn) => { const el = document.getElementById(id + '-' + side); if (el) fn(el); };
  set('select', (el) => { el.value = state.current[side]; });
  set('base', (el) => { el.value = state.base[side]; });
  set('multiply', (el) => { el.checked = state.baseMultiply[side]; el.disabled = state.base[side] === 'none'; });
  set('opacity', (el) => { el.value = state.opacity[side]; });
  set('opacity-label', (el) => { el.textContent = state.opacity[side] + '%'; });
}

// 循環段彩図を選んだ側の地図の右上に、1周期分の色の並びの凡例を出す（それ以外の資料では外す）
const legendControls = {};
function updateLegend(side, def) {
  if (legendControls[side]) { legendControls[side].remove(); legendControls[side] = null; }
  if (def.renderer !== 'cyclic') return;
  const control = L.control({ position: 'topright' });
  control.onAdd = () => {
    const div = document.createElement('div');
    div.className = 'cyclic-legend';
    // 「約3.33 m」「約6.67 m」は、凡例の目盛りにだけ使う丸め。色の計算は小数のまま
    div.innerHTML = `<b>循環段彩（10 m周期）</b>
      <div class="bar"></div>
      <div class="ticks"><span class="t0">0 m</span><span class="t1">約3.33 m</span><span class="t2">約6.67 m</span><span class="t3">10 m</span></div>
      標高差10 mで同じ色に戻ります（標高0 mが基準）
      <div class="note">この色を、白黒の傾斜量図に不透明度50％で重ねています</div>`;
    L.DomEvent.disableClickPropagation(div); // 凡例を押しても、地点を選ばない
    return div;
  };
  control.addTo(maps[side]);
  legendControls[side] = control;
}

// 拡大率が、その資料のタイルの範囲に入っているかを知らせる
function zoomMessage(def, z) {
  if (z < def.minZoom) return `この資料は拡大率${def.minZoom}以上で表示されます（いまは${z}）。もう少し拡大してください。`;
  if (z > def.maxNativeZoom) return `元のタイルは拡大率${def.maxNativeZoom}までです。いまは${z}なので、拡大して引き伸ばした表示です。`;
  return '';
}
function updateZoomStatus(side) {
  const def = state.layerById[state.current[side]];
  document.getElementById('zoom-' + side).textContent = [zoomMessage(def, maps[side].getZoom()), tileNotice[side]].filter(Boolean).join(' ');
  renderCompare();
}

// ===== 2. 左右の同期（移動・ズーム） =====
function setupSync() {
  sides.forEach((from) => {
    const to = from === 'left' ? 'right' : 'left';
    const follow = () => {
      if (syncing) return;
      syncing = true;
      maps[to].setView(maps[from].getCenter(), maps[from].getZoom(), { animate: false });
      syncing = false;
    };
    maps[from].on('move', follow);
    maps[from].on('moveend', follow);
  });
}

// ===== 3. 地点を選ぶ =====
function selectPoint(lat, lng) {
  state.point = { lat, lng };
  sides.forEach((side) => {
    if (markers[side]) markers[side].setLatLng([lat, lng]);
    else markers[side] = L.circleMarker([lat, lng], { radius: 8, color: '#d00', weight: 3, fillOpacity: 0.1 }).addTo(maps[side]);
  });
  document.getElementById('point-line').textContent =
    `地点：北緯 ${lat.toFixed(5)}、東経 ${lng.toFixed(5)}`;
  sides.forEach(renderInfo);
  renderPointMemo();
  fetchLandform(lat, lng);
}

// 2点間の距離（メートル）。Leaflet の機能を使う
const distanceFromPoint = (lat, lng, area) => maps.left.distance([lat, lng], [area.lat, area.lng]);

// ===== 4. 資料情報の表示 =====
// 旧版地形図：タイルセット全体と、この地点の図は別々に出す
function sheetHtml(def) {
  if (!def.sheetInfo) return '';
  const sheet = state.config.sheets[def.sheetInfo];
  let body;
  if (!state.point) {
    body = '<p class="small">地点を選ぶと、該当する図幅の参考書誌を表示します。</p>';
  } else if (distanceFromPoint(state.point.lat, state.point.lng, sheet.confirmedArea) > sheet.confirmedArea.radiusM) {
    body = `<p class="unchecked">この地点の参考書誌：<b>未確認</b>（対応範囲外）</p>
      <p class="small">参考書誌を確認した範囲は、${esc(sheet.confirmedArea.label)}です。図歴は地理院の閲覧サービスや今昔マップの図幅表で確認してください。</p>`;
  } else {
    body = `<dl>
      <dt>図名</dt><dd>${esc(sheet.title)}</dd>
      <dt>縮尺</dt><dd>${esc(sheet.scale)}</dd>
      <dt>測図年</dt><dd>${esc(sheet.survey)}</dd>
      <dt>発行年</dt><dd>${esc(sheet.publish)}</dd>
      <dt>修正</dt><dd>${esc(sheet.revision)}</dd>
      <dt>書誌の出所</dt><dd>${esc(sheet.bibliography)}　<a href="${esc(sheet.bibliographyUrl)}" target="_blank" rel="noopener">PDF</a></dd>
    </dl>
    <p class="small warn">${esc(sheet.note)}</p>`;
  }
  return `<h4><span class="tag doc">参考書誌</span>この地点の図幅（タイルセット全体の年代幅とは別）</h4>${body}`;
}

// 空中写真：個別写真を特定できたときに、利用者が記録する欄
function recordHtml(def) {
  if (def.type !== 'photo') return '';
  const r = state.records[def.id] || {};
  const field = (key, label) =>
    `<label>${label}<br><input type="text" data-record="${def.id}" data-key="${key}" value="${esc(r[key] || '')}"></label><br>`;
  return `<h4><span class="tag user">利用者の記録</span>個別の写真（特定できたときだけ記入）</h4>
    <div class="record">
      <p class="small">上の期間は合成画像の対象期間です。撮影日ではありません。閲覧サービスで元の写真を特定できたら、ここに書きます。</p>
      ${field('agency', '撮影機関')}${field('date', '撮影日')}${field('course', 'コース番号')}${field('number', '写真番号')}${field('url', '閲覧ページのURL')}
    </div>`;
}

function demHtml(def) {
  if (!def.demInfo) return '';
  const d = def.demInfo;
  const row = (label, value) => (value ? `<dt>${label}</dt><dd>${esc(value)}</dd>` : '');
  return `<h4>標高データの情報</h4><dl>
    ${row('元のDEM', d.source)}${row('メッシュ間隔', d.resolution)}${row('色が一周する標高差', d.cycleInterval)}
    ${row('合成方法', d.method)}</dl>`;
}

// 折りたたみ（details）の開閉状態。資料や地点を替えて画面を描き直しても、開閉を保つ
const foldState = {};
function fold(key, title, body, defaultOpen) {
  const open = key in foldState ? foldState[key] : defaultOpen;
  return `<details data-fold="${esc(key)}"${open ? ' open' : ''}><summary>${title}</summary>${body}</details>`;
}
function bindFolds(box) {
  box.querySelectorAll('details[data-fold]').forEach((d) => {
    d.addEventListener('toggle', () => { foldState[d.dataset.fold] = d.open; });
  });
}
const baseName = (side) => (state.base[side] === 'none' ? 'なし' : state.layerById[state.base[side]].name + (state.baseMultiply[side] ? '（資料の上に乗算で合成）' : ''));
const TYPE_LABELS = { base: '現在の地図', map: '旧版地形図', photo: '空中写真', landform: '地形分類図（ラスタ画像）', dem: '標高の表現' };

function renderInfo(side) {
  const def = state.layerById[state.current[side]];
  if (!def) return;
  const box = document.getElementById('info-' + side);
  const checkList = def.toCheck || [];
  const checks = checkList.map((t) => `<li>${esc(t)}</li>`).join('');
  // 見出しのすぐ下に、発表で使う要点だけを出す。詳しい情報は、下の折りたたみに入れる
  const rasterNote = def.type === 'landform'
    ? `<p class="small">この背景は<b>ラスタ画像</b>（原典：${esc(def.originType)}）です。クリック地点の地形分類は、別の情報源（ベクトルタイル）から調べて、上の「クリック地点の地形分類」に出しています。</p>` : '';
  box.innerHTML = `
    <h3>${side === 'left' ? '左' : '右'}：${esc(def.name)}</h3>
    ${def.warning ? `<p class="warn">${esc(def.warning)}</p>` : ''}
    <dl class="key">
      ${def.noAge ? '' : `<dt>年代（幅）</dt><dd>${esc(def.period)}</dd>`}
      ${def.originType ? `<dt>原典</dt><dd>${esc(def.originType)}</dd>` : ''}
      <dt>配信元</dt><dd>${esc(def.provider)}</dd>
      <dt>元のタイル</dt><dd>拡大率 ${def.minZoom}–${def.maxNativeZoom}</dd>
    </dl>
    ${rasterNote}
    <h4>原典・凡例・確認先</h4>
    <ul class="key-list">${(def.links || []).map((l) => `<li>${link(l)}</li>`).join('')}</ul>
    ${def.sheetInfo ? fold(side + ':sheet', 'この地点の図幅（参考書誌）', sheetHtml(def), true) : ''}
    ${fold(side + ':detail', '年代の意味・タイルURL', `<dl>
      ${def.noAge ? '' : `<dt>年代の意味</dt><dd>${esc(def.periodNote)}</dd>`}
      <dt>タイルURL</dt><dd>${esc(def.url)}</dd></dl>`, false)}
    ${def.demInfo ? fold(side + ':dem', '標高データの情報', demHtml(def), false) : ''}
    ${def.type === 'photo' ? fold(side + ':record', '個別の写真の記録（特定できたときだけ記入）', recordHtml(def), false) : ''}
    ${checks ? fold(side + ':check', `<span class="badge-unchecked">未確認</span> 個別に確認が必要な情報（${checkList.length}件。この画面では未確認）`, `<ul>${checks}</ul>`, false) : ''}`;
  bindFolds(box);
  box.querySelectorAll('input[data-record]').forEach((input) => {
    input.addEventListener('input', () => {
      const id = input.dataset.record;
      state.records[id] = { ...(state.records[id] || {}), [input.dataset.key]: input.value };
      updatePreview();
    });
  });
  renderCompare();
}

// 左右の資料の比較表。違う項目は黄色で示す
function renderCompare() {
  const box = document.getElementById('compare-table');
  const defs = sides.map((s) => state.layerById[state.current[s]]);
  if (!box || defs.some((d) => !d)) return;
  const linkList = (d) => (d.links || []).map(link).join('<br>') || '—';
  const rows = [
    ['資料名', (d) => esc(layerLabel(d))],
    ['種類', (d) => esc(TYPE_LABELS[d.type] || d.type)],
    ['年代（幅）', (d) => esc(d.noAge ? '（年代の表示なし）' : d.period)],
    ['原典', (d) => esc(d.originType || '—')],
    ['配信元', (d) => esc(d.provider)],
    ['元のタイル', (d) => `拡大率 ${d.minZoom}–${d.maxNativeZoom}`],
    ['資料の不透明度', (d, i) => `${state.opacity[sides[i]]}%`],
    ['ベースマップ', (d, i) => esc(baseName(sides[i]))],
    ['いまの表示', (d, i) => esc(zoomMessage(d, maps[sides[i]].getZoom()) || '元のタイルで表示（範囲内）'), true],
    ['原典・凡例', linkList, true],
  ];
  const cells = (fn, skipDiff) => {
    const html = defs.map((d, i) => fn(d, i));
    const diff = !skipDiff && html[0] !== html[1];
    return html.map((h) => `<td${diff ? ' class="diff"' : ''}>${h}</td>`).join('');
  };
  box.innerHTML = `<table class="compare"><thead><tr><th></th><th>左</th><th>右</th></tr></thead><tbody>
    ${rows.map(([label, fn, skip]) => `<tr><th>${label}</th>${cells(fn, skip)}</tr>`).join('')}
    </tbody></table><p class="small">黄色の欄は、左右で内容が違う項目です。</p>`;
}

// 左右の背景が地形分類図のとき、その画像の原典を示す（ベクトルタイルとは別の情報源）
function renderRasterOrigin() {
  const box = document.getElementById('raster-origin');
  if (!box) return;
  box.innerHTML = sides.map((side) => {
    const def = state.layerById[state.current[side]];
    const name = side === 'left' ? '左' : '右';
    return def.type === 'landform'
      ? `<div><b>${name}の背景（ラスタ画像）</b>の原典：${esc(def.originType)}</div>`
      : `<div><b>${name}の背景</b>は地形分類図の画像ではありません（${esc(layerLabel(def))}）</div>`;
  }).join('');
}

// ===== 5. 地形分類のベクトルタイル（クリック地点の属性コード） =====
// 経緯度 → タイル番号（地理院タイルは Web メルカトルの z/x/y）
function tileOf(lat, lng, z) {
  const n = 2 ** z;
  const x = Math.floor(((lng + 180) / 360) * n);
  const rad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  return { x, y };
}

// 点が輪（リング）の内側にあるか（光線法）
function inRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
// 外側の輪の中で、穴（内側の輪）の外にあるか
function inPolygon(lng, lat, rings) {
  if (!inRing(lng, lat, rings[0])) return false;
  return !rings.slice(1).some((hole) => inRing(lng, lat, hole));
}
function inGeometry(lng, lat, g) {
  if (g.type === 'Polygon') return inPolygon(lng, lat, g.coordinates);
  if (g.type === 'MultiPolygon') return g.coordinates.some((p) => inPolygon(lng, lat, p));
  return false;
}

// コードから、統合凡例・原典の種類・原典での分類名を調べる
function lookupCode(code) {
  const hit = state.codes.codes[code];
  const originType = state.codes.source[String(code).length] || '不明（コードの桁数が対応表と合わない）';
  if (!hit) return { code, integrated: '（対応表にないコード）', original: '（対応表で確認）', originType, unsure: true };
  return { code, integrated: hit[0], original: hit[1], originType, unsure: hit[2] === 'unsure' };
}

async function fetchLandform(lat, lng) {
  const token = ++vectorToken;
  const z = 16; // 詳細版は拡大率14〜16。いちばん細かい16を使う
  const t = tileOf(lat, lng, z);
  const url = `https://cyberjapandata.gsi.go.jp/xyz/experimental_landformclassification1/${z}/${t.x}/${t.y}.geojson`;
  state.vector = { status: 'loading', items: [], url, message: '' };
  renderVector();
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`タイルを取得できませんでした（${res.status}）。この場所にデータがない可能性があります。`);
    const data = await res.json();
    if (token !== vectorToken) return; // もっと新しいクリックがあったので捨てる
    const items = data.features
      .filter((f) => inGeometry(lng, lat, f.geometry))
      .map((f) => lookupCode(f.properties.code));
    state.vector = { status: 'ok', items, url, message: '' };
  } catch (err) {
    if (token !== vectorToken) return;
    console.error(err);
    state.vector = { status: 'error', items: [], url, message: err.message };
  }
  renderVector();
  updatePreview();
}

// 背景のラスタの原典と、ベクトルの原典を比べた説明。{ text, same } のリストを返す
// 原典の種類が同じでも、背景の画像とベクトルタイルは別々に配信されるデータなので、そのことを書き添える
function rasterRelation() {
  const lines = [];
  sides.forEach((side) => {
    const def = state.layerById[state.current[side]];
    if (def.type !== 'landform' || state.vector.status !== 'ok') return;
    const sideName = side === 'left' ? '左' : '右';
    if (!state.vector.items.length) return;
    const same = state.vector.items.every((i) => i.originType === def.originType);
    lines.push(same
      ? { same: true, text: `${sideName}の背景（${def.originType}）とベクトルの原典の種類は同じです。ただし、背景の画像（ラスタ）とベクトルタイルは別々に配信されたデータで、整備版・時期まで同じとは限りません。` }
      : { same: false, text: `${sideName}の背景の原典は「${def.originType}」ですが、ベクトルのこの地点の原典は「${[...new Set(state.vector.items.map((i) => i.originType))].join('・')}」です。別の原典の情報として読んでください。` });
  });
  return lines;
}

function renderVector() {
  const box = document.getElementById('vector-result');
  const v = state.vector;
  if (v.status === 'none') { box.textContent = '地点を選ぶと表示します。'; return; }
  if (v.status === 'loading') { box.textContent = '調べています…'; return; }
  if (v.status === 'error') {
    box.innerHTML = `<p class="warn">取得できませんでした：${esc(v.message)}</p>
      <p class="small">サーバー（python3 server.py）が動いているか、ネットワークにつながっているか確認してください。取得元：${esc(v.url)}</p>`;
    return;
  }
  if (!v.items.length) {
    box.innerHTML = `<p class="warn">この地点を含む面が、このタイルにありません。</p><p class="small">取得元：${esc(v.url)}</p>`;
    return;
  }
  const rows = v.items.map((i) => `<tr class="origin-${String(i.code).length}"><td>${esc(i.code)}</td><td>${esc(i.integrated)}</td><td>${esc(i.originType)}</td>
    <td>${esc(i.original)}${i.unsure ? ' <span class="warn">（対応表の読み取りに要確認）</span>' : ''}</td></tr>`).join('');
  const rel = rasterRelation().map((l) => `<p class="relation${l.same ? ' same' : ''}">${esc(l.text)}</p>`).join('');
  box.innerHTML = `
    ${rel}
    <table class="vec"><tr><th>属性コード</th><th>統合凡例</th><th>原典の種類</th><th>原典での分類名</th></tr>${rows}</table>
    <p class="small"><span class="tag doc">ベクトルタイルから</span>面が重なる場合は、すべて表示しています。原典の種類は、コードの桁数（5桁＝土地条件図、7桁＝治水地形分類図）による対応表の読み取りです。取得元：${esc(v.url)}</p>
    <p class="small">例：統合凡例が「旧河道」でも、原典の分類名が「旧河道（明瞭）」か「（不明瞭）」かで意味が違います。<a href="https://www.gsi.go.jp/bousaichiri/bousaichiri41017.html" target="_blank" rel="noopener">凡例対応表</a>で確認してください。</p>`;
}

// ===== 5.5 選択地点のメモ（集落と微地形） =====
const POINT_TOL_M = 20; // 同じ地点とみなす距離（m）

function meters(a, b) {
  const dy = (a.lat - b.lat) * 110540;
  const dx = (a.lng - b.lng) * 111320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy);
}
const pairKey = (l, r) => [l, r].sort().join('|'); // 左右を入れ替えても、同じ組み合わせとして扱う
const currentPair = () => ({ left: state.current.left, right: state.current.right });
const nameOf = (id) => (state.layerById[id] ? layerLabel(state.layerById[id]) : id);
const pairLabel = (n) => `左＝${nameOf(n.left)}／右＝${nameOf(n.right)}`;
const coordLabel = (p) => `北緯 ${p.lat.toFixed(5)}、東経 ${p.lng.toFixed(5)}`;

// 選択地点の近くにある、記入済みの観察（資料の組み合わせは問わない）
const notesNear = (p) => (p ? state.pointNotes.filter((n) => meters(n, p) <= POINT_TOL_M) : []);

// 選択地点と、いま比較している資料の組み合わせに当たる記録
function activeNote() {
  const pair = currentPair();
  const key = pairKey(pair.left, pair.right);
  return notesNear(state.point)
    .filter((n) => pairKey(n.left, n.right) === key)
    .sort((a, b) => meters(a, state.point) - meters(b, state.point))[0] || null;
}

function renderPointMemo() {
  if (!state.config || !state.current.left || !state.current.right) return;
  const p = state.point;
  const note = p ? activeNote() : null;
  const pos = document.getElementById('note-position');
  const txt = document.getElementById('note-text');
  pos.disabled = !p;
  txt.disabled = !p;
  pos.value = note ? note.position : '';
  txt.value = note ? note.text : '';
  document.getElementById('point-memo-target').textContent = p
    ? `対象地点：${coordLabel(p)}／いま比較している資料：${pairLabel(currentPair())}`
    : '地図をクリックして地点を選ぶと、記入できます。';
  document.getElementById('point-memo-status').textContent = !p ? ''
    : note ? 'この地点・この資料の組み合わせの記録を表示しています。'
      : 'この地点・この資料の組み合わせの記録は、まだありません。記入すると保存されます。';
  renderPointList();
}

// 記入済みの地点メモの一覧と、以前の形式のメモ
function renderPointList() {
  const list = document.getElementById('point-memo-list');
  list.innerHTML = state.pointNotes.length
    ? '<h4>記入済みの地点メモ（押すと、その地点と資料の組み合わせに戻ります）</h4><ul>'
      + state.pointNotes.map((n, i) => `<li>${esc(coordLabel(n))}｜${esc(pairLabel(n))}｜集落の位置：${esc(n.position || '未記入')}
        <button type="button" data-note="${i}">戻る</button></li>`).join('') + '</ul>'
    : '';
  list.querySelectorAll('[data-note]').forEach((b) => b.addEventListener('click', () => jumpToNote(state.pointNotes[Number(b.dataset.note)])));

  const box = document.getElementById('point-legacy');
  box.innerHTML = state.legacy
    ? `<div class="legacy-box"><b>以前のメモ（地点・資料の記録なし）</b>
        <pre>集落の位置：${esc(state.legacy.position || '未記入')}\n${esc(state.legacy.text)}</pre>
        <span class="small">地点や資料が記録されていない、以前の形式のメモです。どの地点にも割り当てていません。</span>
        <button type="button" data-legacy-delete="1">このメモを削除</button></div>`
    : '';
  box.querySelectorAll('[data-legacy-delete]').forEach((b) => b.addEventListener('click', () => {
    if (!window.confirm('以前のメモを削除します。よろしいですか。')) return;
    state.legacy = null;
    renderPointList();
    updatePreview();
  }));
}

// 記入欄の内容を、いまの地点・資料の組み合わせの記録として保存する
function savePointFields() {
  const p = state.point;
  if (!p) return;
  const position = document.getElementById('note-position').value;
  const text = document.getElementById('note-text').value;
  let note = activeNote();
  if (!note) {
    if (!position && !text.trim()) return;
    note = { lat: p.lat, lng: p.lng, ...currentPair(), position: '', text: '' };
    state.pointNotes.push(note);
  }
  note.position = position;
  note.text = text;
  if (!note.position && !note.text.trim()) state.pointNotes.splice(state.pointNotes.indexOf(note), 1);
  document.getElementById('point-memo-status').textContent = 'この地点・この資料の組み合わせの記録を保存しました。';
  renderPointList();
  updatePreview();
}

// 記入済みの記録の地点と、左右の資料に戻る
function jumpToNote(n) {
  if (!n) return;
  sides.forEach((side) => {
    document.getElementById('select-' + side).value = n[side];
    setLayer(side, n[side]);
  });
  maps.left.setView([n.lat, n.lng], maps.left.getZoom(), { animate: false });
  selectPoint(n.lat, n.lng);
}

// ===== 6. 出典のコピー =====
function recordText(def) {
  if (def.type !== 'photo') return '';
  const r = state.records[def.id] || {};
  const has = ['agency', 'date', 'course', 'number', 'url'].some((k) => r[k]);
  if (!has) return '個別の写真：未特定（年代は合成画像の対象期間で、撮影日とは別）\n';
  return `個別の写真（利用者が閲覧サービスで確認して記入）：撮影機関=${r.agency || '未記入'} / 撮影日=${r.date || '未記入'} / コース番号=${r.course || '未記入'} / 写真番号=${r.number || '未記入'} / 閲覧ページ=${r.url || '未記入'}\n`;
}

function sheetText(def) {
  if (!def.sheetInfo) return '';
  const sheet = state.config.sheets[def.sheetInfo];
  if (!state.point) return '参考書誌：地点未選択（地点を選ぶと、該当する図幅の参考書誌を表示）\n';
  if (distanceFromPoint(state.point.lat, state.point.lng, sheet.confirmedArea) > sheet.confirmedArea.radiusM) {
    return `この地点の参考書誌：未確認（対応範囲外。確認した範囲：${sheet.confirmedArea.label}）\n`;
  }
  return `この地点の参考書誌（レイヤー全体の年代幅とは別）：${sheet.title}／縮尺 ${sheet.scale}／${sheet.survey}／${sheet.publish}／修正：${sheet.revision}\n`
    + `  書誌の出所：${sheet.bibliography}（${sheet.bibliographyUrl}）\n  注記：${sheet.note}\n`;
}

function demText(def) {
  const d = def.demInfo;
  if (!d) return '';
  const row = (label, value) => (value ? `${label}：${value}\n` : '');
  return row('元のDEM', d.source) + row('メッシュ間隔', d.resolution) + row('色が一周する標高差（配色の周期）', d.cycleInterval)
    + row('傾斜量図との合成方法', d.method) + row('出典URL', d.sourceUrl);
}

function sideText(side) {
  const def = state.layerById[state.current[side]];
  const links = (def.links || []).map((l) => `  - ${l.label}：${l.url}`).join('\n');
  const checks = (def.toCheck || []).map((t) => `  - ${t}`).join('\n');
  return `■ ${side === 'left' ? '左' : '右'}の画面\n`
    + `資料名：${def.name}\n`
    + `資料の不透明度：${state.opacity[side]}％\n`
    + `ベースマップ：${baseName(side)}${state.base[side] === 'none' ? '' : '（地理院タイル。' + state.layerById[state.base[side]].url + '）'}\n`
    + (def.noAge ? '' : `レイヤー全体の年代幅：${def.period}\n年代の意味：${def.periodNote}\n`)
    + sheetText(def)
    + recordText(def)
    + `配信元：${def.provider}\n`
    + (def.demInfo && def.demInfo.sourceUrl ? '' : `タイルURL：${def.url}\n`)
    + demText(def)
    + `原典・確認先：\n${links}\n`
    + (def.legendLinks ? `地図記号・凡例の確認先：${def.legendNote || ''}\n${def.legendLinks.map((l) => `  - ${l.label}：${l.url}`).join('\n')}\n` : '')
    + (checks ? `この画面では未確認の情報：\n${checks}\n` : '');
}

function vectorText() {
  const v = state.vector;
  if (v.status !== 'ok') return '■ 地形分類（ベクトルタイル）\n取得できていない、または地点が未選択\n';
  if (!v.items.length) return `■ 地形分類（ベクトルタイル）\nこの地点を含む面なし（取得元：${v.url}）\n`;
  const rows = v.items.map((i) => `  - コード${i.code}／統合凡例：${i.integrated}／原典：${i.originType}／原典での分類名：${i.original}${i.unsure ? '（対応表の読み取りに要確認）' : ''}`).join('\n');
  return `■ 地形分類（ベクトルタイルから。背景のラスタとは別の情報源）\n${rows}\n取得元：${v.url}\n凡例対応表：https://www.gsi.go.jp/bousaichiri/bousaichiri41017.html\n${rasterRelation().map((l) => l.text).join('\n')}\n`;
}

// 選択地点のメモ（集落と微地形）：観察した座標と、観察に使った資料を、記録ごとに付ける
function pointMemoText() {
  const pair = currentPair();
  const key = pairKey(pair.left, pair.right);
  const p = state.point;
  let out = '■ 選択地点のメモ｜集落と微地形\n'
    + `現在の選択地点：${p ? coordLabel(p) : '未選択'}\n`
    + `現在画面に表示している資料：${pairLabel(pair)}\n`;
  const near = notesNear(p).sort((a, b) =>
    (pairKey(b.left, b.right) === key) - (pairKey(a.left, a.right) === key));
  out += `この地点で記入済みの観察（現在の選択地点から約${POINT_TOL_M} m以内。観察に使った資料ごと）：\n`;
  if (!near.length) out += '  なし（この地点では、まだ記入していません）\n';
  near.forEach((n, i) => {
    out += `  [${i + 1}] 観察に使った資料：${pairLabel(n)}${pairKey(n.left, n.right) === key ? '（現在の表示と同じ組み合わせ）' : ''}\n`
      + `      観察した地点：${coordLabel(n)}\n`
      + `      集落の位置（自分の判断）：${n.position || '未記入'}\n`
      + `      読み取りと根拠：${n.text.trim() || '未記入'}\n`;
  });
  if (state.legacy) {
    out += '以前のメモ（地点・資料の記録なし）：\n'
      + `  集落の位置（自分の判断）：${state.legacy.position || '未記入'}\n`
      + `  読み取りと根拠：${state.legacy.text.trim() || '未記入'}\n`;
  }
  return out;
}

// 選択区間のメモ（村境と川・旧河道）：どの区間・どの資料に対する観察かが分かるようにする
function segmentMemoText() {
  const f = state.segmentId && featureOf(state.segmentId);
  if (!f) return '■ 選択区間のメモ｜村境と川・旧河道\n対象区間：未選択\n';
  return `■ 選択区間のメモ｜村境と川・旧河道\n対象区間：${segmentSummary(f)}\n` + segmentReadText();
}

// 出典表記の一覧。いつもの2つに、いま使っている資料の出典を足す
function creditList() {
  const used = sides.map((s) => state.current[s]);
  const list = ['地理院タイル（国土地理院）https://maps.gsi.go.jp/development/ichiran.html', '今昔マップ on the web（谷謙二）'];
  if (used.includes('rapid')) list.push('農研機構 農研機構農業環境研究部門 歴史的農業環境閲覧システム（迅速測図）');
  if (state.villageVisible || state.segmentId) {
    list.push('『幕末期近世村領域データセット』（CODH作成）「幕末期近世村領域データ」（本田謙一氏）を加工。越谷周辺の村境の抽出・加工：細井星也。CC BY-SA 4.0');
  }
  return list;
}

function buildCopyText() {
  const p = state.point;
  const today = new Date().toISOString().slice(0, 10);
  return `【出典メモ：沖積低地の集落と村境を読む】\n`
    + `参照日：${today}\n`
    + `選択地点：${p ? `北緯 ${p.lat.toFixed(5)}、東経 ${p.lng.toFixed(5)}（地図の拡大率 ${maps.left.getZoom()}）` : '未選択'}\n\n`
    + `━━ 資料に記載されていること ━━\n`
    + sideText('left') + '\n' + sideText('right') + '\n' + vectorText() + '\n'
    + (state.villages ? segmentCopyText() + '\n' : '')
    + (typeof iiifCopyText === 'function' ? iiifCopyText() + '\n' : '')
    + `━━ 利用者が地図を見て読み取ったこと（自分の判断） ━━\n`
    + pointMemoText() + '\n'
    + (state.villages ? segmentMemoText() + '\n' : '')
    + `注意：地図の年代は、集落や地形が描かれた時点を示します。集落・地形・村境の成立年ではありません。\n`
    + `出典表記：${creditList().join('／')}\n`;
}

function updatePreview() {
  if (!state.config) return;
  document.getElementById('copy-preview').textContent = buildCopyText();
  saveNotes();
}

// コピーの結果は、ボタンのそばの表示（.copy-status）すべてに出す（ボタンは上と下の2か所）
function setCopyStatus(text) {
  document.querySelectorAll('.copy-status').forEach((el) => { el.textContent = text; });
}
async function copySource() {
  if (!state.point) { setCopyStatus('先に地図をクリックして、地点を選んでください。'); return; }
  const text = buildCopyText();
  try {
    await navigator.clipboard.writeText(text);
    setCopyStatus('コピーしました。メモ帳などに貼り付けて確認してください。');
  } catch (err) {
    // クリップボードが使えない環境では、内容を開いて手でコピーしてもらう
    document.querySelector('#copy-box details').open = true;
    setCopyStatus('自動コピーできませんでした。ページ下の「コピーされる内容を見る」を選んでコピーしてください。');
  }
}

// ===== 6.5 旧村境（背景とは独立したレイヤー） =====
const VILLAGE_NOTICE = '幕末頃の村域を2015年の農業集落境界から推定した線です。幕末当時の境界そのものとは限りません。';
const OVERLAP_CHOICES = [
  '', '境界に沿って川・水路が見える', '境界の一部だけ川・水路に沿っている',
  '川・水路とは重ならない', 'この資料では判断できない',
];

const featureOf = (id) => state.villages.features.find((f) => f.properties.id === id);
const latlngsOf = (f) => f.geometry.coordinates.map(([lng, lat]) => [lat, lng]); // GeoJSON は 経度,緯度 の順

function lineStyle() {
  return { color: '#e6007e', weight: 3, opacity: 1 - state.transparency / 100, bubblingMouseEvents: false };
}

// 左右それぞれの地図に、同じ村境の線を作る（1つの線を2つの地図には載せられないので2つ作る）
function createVillageLayers(side) {
  villageLayers[side] = L.geoJSON(state.villages, {
    style: lineStyle,
    attribution: '幕末期近世村領域データセット（CODH作成）「幕末期近世村領域データ」（本田謙一氏）を加工。越谷周辺の村境の抽出・加工：細井星也。CC BY-SA 4.0',
    onEachFeature: (feature, layer) => {
      layer.bindTooltip(feature.properties.names.join(' ｜ '), { sticky: true });
      layer.on('click', (e) => {
        selectSegment(feature.properties.id);
        selectPoint(e.latlng.lat, e.latlng.lng); // 線をクリックした場所を、選択地点にもする
      });
    },
  });
}

// 表示・非表示、透過率、選んだ区間の強調を、左右の地図に反映する
function applyVillageState() {
  const notice = document.getElementById('village-notice');
  if (!villageLayers.left) { // 村境のデータは、まだ読み込んでいない（最初に表示するときに読み込む）
    notice.textContent = state.villagesLoading ? '村境のデータを読み込んでいます…' : '村境は非表示です。上のチェック、または下の候補の選択で表示します。';
    return;
  }
  sides.forEach((side) => {
    if (highlightLayers[side]) { maps[side].removeLayer(highlightLayers[side]); highlightLayers[side] = null; }
    if (!state.villageVisible || state.hold) {
      maps[side].removeLayer(villageLayers[side]);
      return;
    }
    villageLayers[side].addTo(maps[side]);
    villageLayers[side].setStyle(lineStyle());
    const f = state.segmentId && featureOf(state.segmentId);
    if (f) {
      const opacity = 1 - state.transparency / 100;
      // 黒い縁の上に黄色い線を重ねて、どの背景の上でも見えるようにする
      highlightLayers[side] = L.layerGroup([
        L.polyline(latlngsOf(f), { color: '#222', weight: 9, opacity, interactive: false }),
        L.polyline(latlngsOf(f), { color: '#ffe000', weight: 5, opacity, interactive: false }),
      ]).addTo(maps[side]);
    }
  });
  // 表示中の注意書きは、すぐ下の「出典・注意」に書いてあるので、ここでは状態だけを知らせる
  notice.textContent =
    state.hold ? '一時的に線を隠しています（ボタンを離すと戻ります。選んだ区間は保たれています）。'
      : state.villageVisible ? '推定村境を表示中です。' : '村境は非表示です（選んだ区間は保たれています）。';
}

// 村境のデータ（約0.6 MB）は、初めて表示するときに読み込む（ページの表示を軽くするため）
function ensureVillages() {
  if (state.villages) return Promise.resolve(true);
  if (!state.villagesLoading) {
    state.villagesLoading = fetch('data/villages_koshigaya.geojson')
      .then((res) => {
        if (!res.ok) throw new Error('取得に失敗しました（' + res.status + '）');
        return res.json();
      })
      .then((data) => {
        state.villages = data;
        sides.forEach(createVillageLayers);
        return true;
      })
      .catch((err) => {
        console.error(err);
        state.villagesLoading = null;
        document.getElementById('village-notice').textContent = '旧村境のデータを読み込めませんでした：' + err.message;
        return false;
      });
    applyVillageState();
  }
  return state.villagesLoading;
}

// 村境を表示する（必要なら、データを読み込んでから）。チェックボックスも合わせる
async function showVillages() {
  state.villageVisible = true;
  document.getElementById('village-visible').checked = true;
  if (!(await ensureVillages())) { state.villageVisible = false; document.getElementById('village-visible').checked = false; return false; }
  applyVillageState();
  return true;
}

function selectSegment(id) {
  state.segmentId = id;
  applyVillageState();
  renderPicks();
  renderSegment();
  updatePreview();
}

// 候補の区間：ボタンを作る。押すと、その区間を選び、左右の地図をその場所へ動かす
function renderPicks() {
  const box = document.getElementById('village-picks');
  box.innerHTML = '';
  state.picks.forEach((p) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = p.segmentId === state.segmentId ? 'active' : '';
    b.textContent = `${p.number} ${p.title}（${p.short}）― ${p.tag}`;
    b.addEventListener('click', () => selectPick(p));
    box.appendChild(b);
  });
}

async function selectPick(p) {
  if (!(await showVillages())) return; // 候補を選ぶと、村境を自動で表示する
  maps.left.setView([p.view.lat, p.view.lng], p.view.zoom, { animate: false }); // 右は同期で付いてくる
  selectSegment(p.segmentId);
  // 区間の中ほどの点を、選択地点にする（出典コピーに地点が入る）
  const c = featureOf(p.segmentId).geometry.coordinates;
  const mid = c[Math.floor(c.length / 2)];
  selectPoint(mid[1], mid[0]);
}

function villageLine(vid) {
  const v = state.villages.villages[vid];
  return `${v.mura_name}（${v.mura_yomi}）：${v.kuni_name}国${v.gun_name}／石高 ${v.kokudaka}／領分 ${v.ryobun}`;
}

function segmentSummary(f) {
  const c = f.geometry.coordinates;
  const a = c[0], b = c[c.length - 1];
  const pt = (p) => `北緯${p[1].toFixed(5)}・東経${p[0].toFixed(5)}`;
  return `${f.properties.names.join(' ｜ ')}の境（区間ID ${f.properties.id}）、長さ約${f.properties.length_m} m、両端：${pt(a)}から${pt(b)}まで`;
}

const LINE_TYPES = [
  '', '行政界（町村界・郡界などの境界線）', '水路・用水路', '川の岸（河岸）', '堤', '道',
  'どの種類か判別できない', 'その他',
];
const emptyRead = () => ({ overlap: '', lineType: '', legend: '', text: '' });

function readOf(layerId) {
  return { ...emptyRead(), ...((state.reads[state.segmentId] || {})[layerId] || {}) };
}

const optionsHtml = (choices, selected) =>
  choices.map((o) => `<option value="${esc(o)}"${o === selected ? ' selected' : ''}>${o || '（まだ決めていない）'}</option>`).join('');

// 候補の区間なら、場所の目印・見比べ方・AIが画像で見たことを出す（確定した判読ではない）
function pickMemoHtml() {
  const p = state.picks.find((x) => x.segmentId === state.segmentId);
  if (!p) return '';
  return `<h4><span class="tag doc">候補メモ</span>${esc(p.number)} ${esc(p.title)}：${esc(p.tag)}</h4>
    <dl class="pick-memo">
      <dt>場所の目印</dt><dd>${esc(p.landmark)}</dd>
      <dt>見比べ方</dt><dd>${esc(p.compare)}</dd>
      <dt>参考メモ（AIによる仮の観察・要確認）</dt><dd>${esc(p.seen)}</dd>
    </dl>`;
}

function renderSegment() {
  const box = document.getElementById('segment-result');
  const f = state.segmentId && featureOf(state.segmentId);
  if (!f) {
    box.textContent = '地図上のピンクの線をクリックするか、上の候補ボタンを押すと、その区間が左右の地図で黄色く強調されます。';
    return;
  }
  const form = (side) => {
    const def = state.layerById[state.current[side]];
    const r = readOf(def.id);
    const isMap = def.type === 'map';
    const lineSel = isMap ? `<label>背景で見ている線の種類（自分の判断）<br>
        <select data-read="${esc(def.id)}" data-key="lineType">${optionsHtml(LINE_TYPES, r.lineType)}</select></label>
      <div class="legend-box"><b>地図記号・凡例の確認先</b><br>${esc(def.legendNote || '')}<br>${(def.legendLinks || []).map(link).join(' ／ ')}</div>
      <label>確認できた図式名（分かれば）<br><input type="text" data-read="${esc(def.id)}" data-key="legend" value="${esc(r.legend)}" placeholder="例：明治33年式（確認できたときだけ）"></label>` : '';
    return `<div><h4>${side === 'left' ? '左' : '右'}の資料で見たこと<br><span class="small">${esc(layerLabel(def))}</span></h4>
      ${lineSel}
      <label>村境と川・水路の重なり（自分の判断）<br><select data-read="${esc(def.id)}" data-key="overlap">${optionsHtml(OVERLAP_CHOICES, r.overlap)}</select></label>
      <label class="block">見たものと根拠<br><textarea rows="3" data-read="${esc(def.id)}" data-key="text" placeholder="例：境界に沿って細い水路が描かれています">${esc(r.text)}</textarea></label></div>`;
  };
  box.innerHTML = `
    <h3>${esc(f.properties.names.join(' ｜ '))}の境（約${f.properties.length_m} m）</h3>
    <p class="village-notice">${esc(VILLAGE_NOTICE)}</p>
    <h4><span class="tag doc">データセットの記載</span>両側の村</h4>
    <ul>${f.properties.villages.map((v) => `<li>${esc(villageLine(v))}</li>`).join('')}</ul>
    <p class="small">村の表す時期：幕末期（慶応年間頃）の近世村。石高は旧高旧領取調帳による（データセット公式ページの記載）。区間ID：${esc(f.properties.id)}</p>
    ${pickMemoHtml()}
    <h4><span class="tag user">自分の読み取り</span>背景を替えても、この区間の記入内容は保たれます</h4>
    <p class="small">線の下の細い線を読むときは、上の「押している間だけ線を隠す」を押したまま地図を見ます（旧版地形図では、村境は線の位置の下にある行政界・水路・河岸のどれかを見分けます）。</p>
    <div class="segment-cols">${form('left')}${form('right')}</div>
    <label class="block"><span class="tag user">自分の解釈</span> この区間について、二つ以上の資料を見比べて言えること：
      <textarea rows="3" data-interp="1" placeholder="例：南側は川の湾曲に沿っていますが、北東側は川から離れています。川がいつ流れていたかは、別の資料で確かめます。">${esc(state.interp[state.segmentId] || '')}</textarea></label>
    <p class="small">注意：境界と重なる川や旧河道らしい地形が見えても、川がいつ流れていたかは、この画面だけでは分かりません。別の資料で確かめます。</p>`;
  box.querySelectorAll('[data-read]').forEach((el) => {
    const save = () => {
      const all = (state.reads[state.segmentId] = state.reads[state.segmentId] || {});
      all[el.dataset.read] = { ...emptyRead(), ...(all[el.dataset.read] || {}), [el.dataset.key]: el.value };
      updatePreview();
    };
    el.addEventListener('input', save);
    el.addEventListener('change', save);
  });
  box.querySelector('[data-interp]').addEventListener('input', (e) => {
    state.interp[state.segmentId] = e.target.value;
    updatePreview();
  });
}

function segmentCopyText() {
  const f = state.segmentId && featureOf(state.segmentId);
  const src = state.villages && state.villages.source;
  if (!f) return '■ 旧村境（幕末の推定村境）\n選択区間：未選択\n';
  return '■ 旧村境（幕末の推定村境）\n'
    + `選択区間：${segmentSummary(f)}\n`
    + f.properties.villages.map((v) => `  - ${villageLine(v)}\n`).join('')
    + '村の表す時期：幕末期（慶応年間頃）の近世村\n'
    + `境界の由来：${src.shapeOrigin}\n`
    + `境界データ：${src.dataset}（${src.license}）／配信：${src.tiles}／公式地図：https://geoshape.ex.nii.ac.jp/av/vector/\n`
    + `加工：${src.method}（抽出日 ${src.extracted}）\n`;
}

function segmentReadText() {
  if (!state.segmentId) return '';
  const reads = state.reads[state.segmentId] || {};
  const ids = [...new Set([state.current.left, state.current.right, ...Object.keys(reads)])].filter((id) => state.layerById[id]);
  const groups = [
    ['map', '旧版地形図・迅速測図での観察'], ['photo', '空中写真での観察'],
    ['landform', '地形分類図での観察'], ['dem', '標高の表現での観察'], ['base', '現在の地図での観察'],
  ];
  let out = '';
  groups.forEach(([type, title]) => {
    const list = ids.filter((id) => state.layerById[id].type === type);
    if (!list.length) return;
    out += `${title}：\n` + list.map((id) => {
      const def = state.layerById[id];
      const r = { ...emptyRead(), ...(reads[id] || {}) };
      const parts = [];
      if (type === 'map') parts.push(`見ている線の種類=${r.lineType || '未記入'}`, `図式名=${r.legend || '未確認'}`);
      parts.push(`村境と川・水路の重なり=${r.overlap || '未記入'}`);
      return `  - ${layerLabel(def)}：${parts.join('／')}／根拠：${r.text.trim() || '未記入'}`;
    }).join('\n') + '\n';
  });
  out += `この区間についての解釈（自分の判断）：${(state.interp[state.segmentId] || '').trim() || '未記入'}\n`
    + '（川がいつ流れていたかは、別の資料で確かめます）\n';
  return out;
}

// 記入内容をこのブラウザに保存する（再読み込みしても残る。外部には送らない）
const NOTES_KEY = 'lowland-notes-v1';
function saveNotes() {
  if (!notesLoaded) return; // 読み込む前に、空の内容で上書きしない
  try {
    localStorage.setItem(NOTES_KEY, JSON.stringify({
      reads: state.reads, interp: state.interp, records: state.records,
      pointNotes: state.pointNotes, legacy: state.legacy,
    }));
  } catch (err) { /* 保存できない環境では、保存せずに続ける */ }
}
function loadNotes() {
  try {
    const n = JSON.parse(localStorage.getItem(NOTES_KEY) || 'null');
    if (n) {
      state.reads = n.reads || {};
      state.interp = n.interp || {};
      state.records = n.records || {};
      if (Array.isArray(n.pointNotes)) {
        state.pointNotes = n.pointNotes.filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng) && x.left && x.right);
        state.legacy = n.legacy || null;
      } else if (n.position || n.text) {
        // 以前の形式：地点も資料も記録されていない。どの地点にも割り当てず、そのまま読めるように残す
        state.legacy = { position: n.position || '', text: n.text || '' };
      }
    }
  } catch (err) { /* 壊れた保存内容は使わない */ }
  notesLoaded = true;
}

// ===== 7. 起動 =====
async function start() {
  try {
    const [config, codes] = await Promise.all([
      fetch('data/layers.json').then((r) => r.json()),
      fetch('data/landform_codes.json').then((r) => r.json()),
    ]);
    state.config = config;
    state.codes = codes;
    config.layers.forEach((l) => { state.layerById[l.id] = l; });
  } catch (err) {
    console.error(err);
    document.getElementById('point-line').textContent =
      'データを読み込めませんでした。サーバー（python3 server.py）が動いているか確認してください：' + err.message;
    return;
  }

  // 資料とベースマップの選択肢を作る。資料は、標準地図を含む全部。ベースマップは、標準地図・淡色地図・なし
  sides.forEach((side) => {
    const select = document.getElementById('select-' + side);
    select.innerHTML = state.config.layers.filter((l) => l.id !== 'pale').map((l) => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
    const baseSelect = document.getElementById('base-' + side);
    baseSelect.innerHTML = state.config.layers.filter((l) => l.type === 'base').map((l) => `<option value="${esc(l.id)}">${esc(l.name.replace('（現在）', ''))}</option>`).join('')
      + '<option value="none">なし</option>';
    createMap(side);
    select.value = state.config.start[side];
    select.addEventListener('change', () => setLayer(side, select.value));
    baseSelect.addEventListener('change', () => setBase(side, baseSelect.value));
    document.getElementById('multiply-' + side).addEventListener('change', (e) => {
      state.baseMultiply[side] = e.target.checked;
      applyBaseBlend(side);
      renderCompare();
      updatePreview();
    });
    document.getElementById('opacity-' + side).addEventListener('input', (e) => setOpacity(side, Number(e.target.value)));
  });
  setupSync();
  if (typeof initIiifOverlay === 'function') await initIiifOverlay(); // 絵図の重ね合わせ（試験機能）

  // 旧村境：データは、初めて表示するときに読み込む。操作欄は、いまのうちに用意する
  // 最初は非表示。ブラウザが再読み込み時にチェックを復元しても、ここで外す
  document.getElementById('village-visible').checked = false;
  state.villageVisible = false;
  applyVillageState();
  document.getElementById('village-visible').addEventListener('change', async (e) => {
    state.villageVisible = e.target.checked;
    if (state.villageVisible) await showVillages();
    else applyVillageState();
  });
  document.getElementById('village-transparency').addEventListener('input', (e) => {
    state.transparency = Number(e.target.value);
    document.getElementById('village-transparency-label').textContent = state.transparency + '%';
    applyVillageState();
  });
  document.getElementById('village-clear').addEventListener('click', () => selectSegment(null));
  // 押している間だけ線を隠す（選んだ区間は保つ）
  const hold = document.getElementById('village-hold');
  const setHold = (v) => { if (state.hold !== v) { state.hold = v; applyVillageState(); } };
  hold.addEventListener('pointerdown', (e) => { e.preventDefault(); setHold(true); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((t) => hold.addEventListener(t, () => setHold(false)));
  window.addEventListener('blur', () => setHold(false));
  // 見比べやすい区間の候補（なくても、ほかの機能は使える）
  try {
    state.picks = (await (await fetch('data/segments.json')).json()).picks;
    renderPicks();
  } catch (err) { console.error(err); }

  loadNotes();
  // 左右の初期の資料を先に決めておく（左を設定する途中で、右の資料の情報も使うため）
  sides.forEach((side) => { state.current[side] = state.config.start[side]; });
  sides.forEach((side) => setLayer(side, state.config.start[side]));

  document.getElementById('external-links').innerHTML = state.config.externalLinks
    .map((l) => `<li>${link(l)}<br><span class="small">${esc(l.note)}</span></li>`).join('');
  document.getElementById('note-position').addEventListener('change', savePointFields);
  document.getElementById('note-text').addEventListener('input', savePointFields);
  renderPointMemo();
  document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', copySource));
  updatePreview();
}

start();
