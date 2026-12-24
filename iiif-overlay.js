// IIIF絵図の重ね合わせ（試験機能）
// IIIF Manifest の URL から絵図の画像を読み込み、左右の地図に重ねて、手作業で位置を合わせる。
// 簡易的な位置合わせの試作で、精密なジオリファレンスや幾何補正（ゆがみの補正）は行わない。
// 画像ファイルはこのフォルダに保存せず、IIIF の配信元から、閲覧者のブラウザが直接読み込む。
//
// しくみ：絵図の位置を「中心の緯度経度・幅（m）・回転角」で持つ。
// 地図を動かしたり拡大したりするたびに、この値から画面上の位置を計算し直すので、
// 地図との相対位置が保たれる。左右の地図で同じ値を使うので、左右の同期も損なわない。

const iiif = {
  presets: [],
  preset: null,        // いま入力されている URL に当たるプリセット（なければ null）
  loaded: false,
  manifestUrl: '',
  meta: null,          // Manifest から読み取った記載
  canvases: [],        // 画像の候補（Manifest の中の1枚1枚）
  imageUrl: '',
  aspect: 1,           // 横 ÷ 縦
  center: null,        // { lat, lng }
  widthM: 2000,        // 絵図の横幅（地図上の距離、m）
  defaultWidthM: 2000,
  rotation: 0,         // 度。右回りが＋
  transparency: 40,    // %（村境の「透過率」と同じ考え方。大きいほど透ける）
  show: { left: true, right: true }, // 絵図を表示するか（左右の地図で別々）
  adjust: false,       // true の間は、地図の上で絵図をドラッグして動かせる
  layers: {},          // 左右の画像要素 { left: {map, img}, right: {map, img} }
};

const iiifEl = (id) => document.getElementById(id);
const IIIF_WIDTH_MIN = 200, IIIF_WIDTH_MAX = 20000; // 横幅の範囲（m）

// ===== 小さな道具 =====
// 地図上の 1 m が、その拡大率で何ピクセルか（Web メルカトル）
function iiifPixelsPerMeter(zoom, lat) {
  return (256 * 2 ** zoom) / (2 * Math.PI * 6378137 * Math.cos((lat * Math.PI) / 180));
}
// http / https の URL だけを通す（リンクや画像に、変な URL を入れないため）
function iiifSafeUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : '';
  } catch (err) { return ''; }
}
// IIIF の文字（文字列・言語ごとの表・配列のどれでも来る）を、1つの文字列にする
function iiifText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(iiifText).filter(Boolean).join(' / ');
  if (typeof v === 'object') {
    if ('@value' in v) return iiifText(v['@value']);
    const key = v.ja ? 'ja' : v.none ? 'none' : Object.keys(v)[0];
    return key ? iiifText(v[key]) : '';
  }
  return String(v);
}
const iiifFirst = (v) => (Array.isArray(v) ? v[0] : v);
const iiifPlain = (v) => iiifText(v).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

// ===== Manifest の読み取り（IIIF Presentation API の 2 と 3 に対応） =====
function iiifParseManifest(m) {
  const isV3 = !!m.items && !m.sequences;
  const rawCanvases = isV3 ? (m.items || []) : ((m.sequences || [])[0] || {}).canvases || [];
  const canvases = rawCanvases.map((c, i) => {
    let body, svc;
    if (isV3) {
      const anno = ((c.items || [])[0] || {}).items;
      body = iiifFirst(anno && anno[0] && anno[0].body) || {};
    } else {
      body = ((c.images || [])[0] || {}).resource || {};
    }
    svc = iiifFirst(body.service) || {};
    const serviceId = svc['@id'] || svc.id || '';
    return {
      label: iiifText(c.label) || `画像 ${i + 1}`,
      width: Number(c.width || body.width) || 0,
      height: Number(c.height || body.height) || 0,
      serviceId: serviceId.replace(/\/$/, ''),
      directUrl: body['@id'] || body.id || '',
    };
  }).filter((c) => c.serviceId || c.directUrl);

  const meta = {
    label: iiifText(m.label),
    // 帰属（利用者に表示するよう求められている文）。v2 は attribution、v3 は requiredStatement
    attribution: iiifText(m.attribution) || (m.requiredStatement ? `${iiifText(m.requiredStatement.label)}：${iiifText(m.requiredStatement.value)}` : ''),
    license: iiifText(m.license) || iiifText(m.rights),
    related: [],
    // 値に HTML のタグ（リンクや画像）が入っていることがあるので、タグを除いた文字だけを使う
    pairs: (m.metadata || []).map((p) => [iiifPlain(p.label), iiifPlain(p.value)]).filter((p) => p[0] || p[1]),
    version: isV3 ? 'Presentation API 3' : 'Presentation API 2',
  };
  // 資料のページ（v2 は related、v3 は homepage）
  const rel = [].concat(m.related || [], m.homepage || []);
  rel.forEach((r) => {
    const url = iiifSafeUrl(typeof r === 'string' ? r : r['@id'] || r.id);
    if (url) meta.related.push({ url, label: typeof r === 'string' ? '' : iiifText(r.label) });
  });
  return { canvases, meta };
}

// 画像の URL の候補を、軽いものから順に並べる（取れなければ次を試す）
function iiifImageCandidates(c) {
  const list = [];
  if (c.serviceId) {
    const w = c.width ? Math.min(c.width, 2400) : 2400; // 大きすぎる画像は避ける
    list.push(`${c.serviceId}/full/${w},/0/default.jpg`);
    list.push(`${c.serviceId}/full/full/0/default.jpg`);
  }
  if (c.directUrl) list.push(c.directUrl);
  return list.map(iiifSafeUrl).filter(Boolean);
}
function iiifProbe(urls) {
  return new Promise((resolve, reject) => {
    const next = (i) => {
      if (i >= urls.length) { reject(new Error('画像を読み込めませんでした。')); return; }
      const im = new Image();
      im.onload = () => resolve({ url: urls[i], w: im.naturalWidth, h: im.naturalHeight });
      im.onerror = () => next(i + 1);
      im.src = urls[i];
    };
    next(0);
  });
}

// ===== 表示（左右の地図に、同じ位置・大きさ・向きで置く） =====
function iiifPlace(side, zoomTarget) {
  const L_ = iiif.layers[side];
  if (!L_ || !iiif.center) return;
  const map = L_.map;
  const zoom = zoomTarget ? zoomTarget.zoom : map.getZoom();
  const lat = iiif.center.lat;
  const wNow = iiif.widthM * iiifPixelsPerMeter(map.getZoom(), lat); // いまの拡大率での横幅（px）
  const hNow = wNow / iiif.aspect;
  let pt, k = 1;
  if (zoomTarget) {
    // 拡大・縮小のアニメーション中：移動先の拡大率で、あるべき位置と倍率を計算する
    const half = map.getSize().divideBy(2);
    const origin = map.project(zoomTarget.center, zoom).subtract(half).add(L.DomUtil.getPosition(map.getPane('mapPane'))).round();
    pt = map.project(L.latLng(iiif.center), zoom).subtract(origin);
    k = iiifPixelsPerMeter(zoom, lat) / iiifPixelsPerMeter(map.getZoom(), lat);
  } else {
    pt = map.latLngToLayerPoint(iiif.center);
  }
  const img = L_.img;
  img.style.width = wNow + 'px';
  img.style.height = hNow + 'px';
  img.style.transform = `translate3d(${pt.x - wNow / 2}px, ${pt.y - hNow / 2}px, 0) rotate(${iiif.rotation}deg) scale(${k})`;
  img.style.opacity = String(1 - iiif.transparency / 100);
  img.style.display = iiif.show[side] && iiif.loaded ? 'block' : 'none';
  img.style.pointerEvents = iiif.adjust ? 'auto' : 'none';
  img.style.cursor = iiif.adjust ? 'move' : '';
  img.style.touchAction = iiif.adjust ? 'none' : '';
  img.classList.toggle('iiif-adjusting', iiif.adjust); // 絵図を動かすモードの間は、枠を付けて見分けやすくする
}
const iiifRefresh = () => ['left', 'right'].forEach((s) => iiifPlace(s));

function iiifCreateLayers() {
  ['left', 'right'].forEach((side) => {
    const map = maps[side];
    // 絵図専用の層。地図タイルの上、村境の線の下に置く
    const pane = map.createPane('iiif');
    pane.style.zIndex = 300;
    const img = document.createElement('img');
    img.className = 'leaflet-image-layer leaflet-zoom-animated iiif-image';
    img.alt = '重ね合わせた絵図（試験機能）';
    img.draggable = false;
    img.style.position = 'absolute';
    img.style.left = '0';
    img.style.top = '0';
    img.style.display = 'none';
    img.style.transformOrigin = '50% 50%';
    pane.appendChild(img);
    L.DomEvent.disableClickPropagation(img); // 絵図をつかんでも、地図は動かず、地点も選ばない
    iiif.layers[side] = { map, img };
    map.on('move zoom viewreset zoomend moveend resize', () => iiifPlace(side));
    map.on('zoomanim', (e) => iiifPlace(side, { zoom: e.zoom, center: e.center }));
    iiifBindDrag(side, img);
  });
}

// 「地図の上でドラッグして動かす」：絵図の中心の緯度経度を、指の動きだけずらす
function iiifBindDrag(side, img) {
  let start = null;
  img.addEventListener('pointerdown', (e) => {
    if (!iiif.adjust) return;
    const map = iiif.layers[side].map;
    start = { x: e.clientX, y: e.clientY, pt: map.latLngToLayerPoint(iiif.center) };
    img.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  img.addEventListener('pointermove', (e) => {
    if (!start) return;
    const map = iiif.layers[side].map;
    const ll = map.layerPointToLatLng(L.point(start.pt.x + e.clientX - start.x, start.pt.y + e.clientY - start.y));
    iiif.center = { lat: ll.lat, lng: ll.lng };
    iiifRefresh();
    iiifSyncControls();
  });
  const end = () => { start = null; };
  img.addEventListener('pointerup', end);
  img.addEventListener('pointercancel', end);
}

// ===== 操作パネル =====
function iiifWidthToSlider(w) { return 50 * Math.log10(Math.min(IIIF_WIDTH_MAX, Math.max(IIIF_WIDTH_MIN, w)) / IIIF_WIDTH_MIN); }
function iiifSliderToWidth(v) { return IIIF_WIDTH_MIN * 10 ** (Number(v) / 50); }
// 左右それぞれの表示状態を、文にする
const iiifShowText = () => `左：${iiif.show.left ? '表示' : '非表示'}・右：${iiif.show.right ? '表示' : '非表示'}`;
const iiifFmtWidth = (w) => (w >= 1000 ? `${(w / 1000).toFixed(2)} km` : `${Math.round(w)} m`);

function iiifSyncControls() {
  iiifEl('iiif-show-left').checked = iiif.show.left;
  iiifEl('iiif-show-right').checked = iiif.show.right;
  iiifEl('iiif-transparency').value = iiif.transparency;
  iiifEl('iiif-transparency-label').textContent = iiif.transparency + '%';
  iiifEl('iiif-scale').value = iiifWidthToSlider(iiif.widthM);
  iiifEl('iiif-scale-label').textContent = '横幅 約' + iiifFmtWidth(iiif.widthM);
  iiifEl('iiif-rotate').value = iiif.rotation;
  iiifEl('iiif-rotate-label').textContent = iiif.rotation.toFixed(1) + '°';
  iiifEl('iiif-drag').checked = iiif.adjust;
  iiifEl('iiif-position').textContent = iiif.center
    ? `絵図の中心：北緯 ${iiif.center.lat.toFixed(5)}、東経 ${iiif.center.lng.toFixed(5)}` : '';
  // 地図を動かすのか、絵図を動かすのかを、いつも画面に出す
  const mode = iiifEl('iiif-mode');
  mode.textContent = iiif.adjust ? 'ドラッグの対象：絵図（地図は動きません）' : 'ドラッグの対象：地図';
  mode.classList.toggle('on', iiif.adjust);
  const title = iiif.loaded ? ((iiif.preset && iiif.preset.title) || (iiif.meta && iiif.meta.label) || '絵図') : '';
  iiifEl('iiif-summary-state').textContent = iiif.loaded
    ? `（${title}：${iiifShowText()}。${iiif.adjust ? 'ドラッグで絵図を動かすモード' : ''}）`
    : '（未読み込み。開いて Manifest を読み込みます）';
}

function iiifEnableControls(on) {
  iiifEl('iiif-controls').querySelectorAll('input, button').forEach((el) => { el.disabled = !on; });
}

// 位置・大きさ・向きを、初期状態に戻す（透過率と表示・非表示は、そのまま）。
// 絵図は、いま地図の中央に見えている場所に置き直す
function iiifReset() {
  const c = maps.left.getCenter();
  iiif.center = { lat: c.lat, lng: c.lng };
  iiif.widthM = iiif.defaultWidthM;
  iiif.rotation = 0;
  iiifRefresh();
  iiifSyncControls();
}

function iiifMove(dxFrac, dyFrac) {
  // 横幅の 2% を1回の移動量にする（北が上、東が右）
  const step = iiif.widthM * 0.02;
  iiif.center = {
    lat: iiif.center.lat + (dyFrac * step) / 110540,
    lng: iiif.center.lng + (dxFrac * step) / (111320 * Math.cos((iiif.center.lat * Math.PI) / 180)),
  };
  iiifRefresh();
  iiifSyncControls();
}

function iiifBindControls() {
  ['left', 'right'].forEach((side) => {
    iiifEl('iiif-show-' + side).addEventListener('change', (e) => { iiif.show[side] = e.target.checked; iiifRefresh(); iiifSyncControls(); updatePreview(); });
  });
  iiifEl('iiif-transparency').addEventListener('input', (e) => { iiif.transparency = Number(e.target.value); iiifRefresh(); iiifSyncControls(); updatePreview(); });
  iiifEl('iiif-scale').addEventListener('input', (e) => { iiif.widthM = iiifSliderToWidth(e.target.value); iiifRefresh(); iiifSyncControls(); updatePreview(); });
  iiifEl('iiif-rotate').addEventListener('input', (e) => { iiif.rotation = Number(e.target.value); iiifRefresh(); iiifSyncControls(); updatePreview(); });
  iiifEl('iiif-rotate-minus').addEventListener('click', () => { iiif.rotation = Math.max(-180, iiif.rotation - 0.5); iiifRefresh(); iiifSyncControls(); updatePreview(); });
  iiifEl('iiif-rotate-plus').addEventListener('click', () => { iiif.rotation = Math.min(180, iiif.rotation + 0.5); iiifRefresh(); iiifSyncControls(); updatePreview(); });
  iiifEl('iiif-drag').addEventListener('change', (e) => { iiif.adjust = e.target.checked; iiifRefresh(); iiifSyncControls(); });
  iiifEl('iiif-up').addEventListener('click', () => { iiifMove(0, 1); updatePreview(); });
  iiifEl('iiif-down').addEventListener('click', () => { iiifMove(0, -1); updatePreview(); });
  iiifEl('iiif-left').addEventListener('click', () => { iiifMove(-1, 0); updatePreview(); });
  iiifEl('iiif-right').addEventListener('click', () => { iiifMove(1, 0); updatePreview(); });
  iiifEl('iiif-reset').addEventListener('click', () => { iiifReset(); updatePreview(); });
  // ドラッグが終わったときにも、コピー用の内容を更新する
  window.addEventListener('pointerup', () => { if (iiif.adjust) updatePreview(); });
}

// ===== 読み込み =====
function iiifSetStatus(text, isError) {
  const el = iiifEl('iiif-status');
  el.textContent = text;
  el.className = isError ? 'warn' : 'small';
}

function iiifMetaHtml() {
  const p = iiif.preset, m = iiif.meta;
  if (!m) return '';
  const link_ = (u, label) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(label || u)}</a>`;
  const row = (k, v) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : '');
  const manifestLinks = m.related.map((r) => link_(r.url, r.label)).join('<br>');
  const pairs = m.pairs.map(([k, v]) => `<li>${esc(k)}：${esc(v)}</li>`).join('');
  return `
    <h4><span class="tag doc">資料の記載</span>${p ? '指示された公式目録の記載' : '資料名'}</h4>
    <dl>
      ${row('資料名', esc(p ? p.title : m.label))}
      ${p ? row('時代', esc(p.era)) : ''}
      ${p ? row('公開元', esc(p.provider)) : ''}
      ${p ? row('利用条件', `${esc(p.license)}（${link_(p.licenseUrl, 'ライセンス条文')}）`) : ''}
      ${p ? row('原典（目録）', link_(p.catalogUrl)) : ''}
      ${row('IIIF Manifest', link_(iiif.manifestUrl))}
    </dl>
    <h4><span class="tag doc">読み込んだ Manifest の記載</span>${esc(m.version)}</h4>
    <dl>
      ${row('Manifest の資料名', esc(m.label) || '（記載なし）')}
      ${row('所蔵機関・帰属（Manifest）', esc(m.attribution) || '（Manifest に記載なし。原典の目録で確認）')}
      ${row('利用条件（Manifest）', m.license ? (iiifSafeUrl(m.license) ? link_(m.license) : esc(m.license)) : '（Manifest に記載なし。原典の目録で確認）')}
      ${manifestLinks ? row('Manifest が示す関連ページ', manifestLinks) : ''}
    </dl>
    ${pairs ? `<details><summary>Manifest のそのほかの記載（${m.pairs.length}件）</summary><ul>${pairs}</ul></details>` : ''}
    ${p ? `<p class="small">${esc(p.holderNote)}。利用条件は、読み込んだ Manifest の記載と、公式目録の両方で確かめてください。</p>` : ''}`;
}

// 地図の出典表示（右下）に、絵図の出典を出す／外す
function iiifSetAttribution(on) {
  const text = iiif.preset ? iiif.preset.attributionText : `IIIF絵図：${(iiif.meta && iiif.meta.label) || iiif.manifestUrl}（利用条件は原典で確認）`;
  iiif._attrText = iiif._attrText || '';
  ['left', 'right'].forEach((s) => {
    if (iiif._attrText) maps[s].attributionControl.removeAttribution(iiif._attrText);
    if (on) maps[s].attributionControl.addAttribution(esc(text));
  });
  iiif._attrText = on ? esc(text) : '';
}

async function iiifLoad() {
  const url = iiifSafeUrl(iiifEl('iiif-url').value.trim());
  if (!url) { iiifSetStatus('Manifest の URL（https:// で始まるもの）を入れてください。', true); return; }
  iiifSetStatus('Manifest を読み込んでいます…');
  iiifEnableControls(false);
  iiifEl('iiif-load').disabled = false;
  iiif.loaded = false;
  iiifRefresh();
  iiifSetAttribution(false);
  try {
    let json;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Manifest を取得できませんでした（${res.status}）。`);
      json = await res.json();
    } catch (err) {
      // ブラウザは、配信元が許可していないと、他のサイトの JSON を読ませない（CORS）。その場合もここに来る
      throw new Error(`${err.message || err}（ネットワークの問題、または配信元がブラウザからの読み込みを許可していない可能性があります）`);
    }
    const parsed = iiifParseManifest(json);
    if (!parsed.canvases.length) throw new Error('Manifest に、使える画像が見つかりませんでした。');
    iiif.manifestUrl = url;
    iiif.meta = parsed.meta;
    iiif.canvases = parsed.canvases;
    iiif.preset = iiif.presets.find((p) => p.manifestUrl === url) || null;
    const sel = iiifEl('iiif-canvas');
    sel.innerHTML = parsed.canvases.map((c, i) => `<option value="${i}">${esc(c.label)}</option>`).join('');
    iiifEl('iiif-canvas-row').hidden = parsed.canvases.length < 2;
    await iiifShowCanvas(0);
  } catch (err) {
    console.error(err);
    iiifSetStatus('読み込めませんでした：' + (err.message || err), true);
  }
}

async function iiifShowCanvas(i) {
  const c = iiif.canvases[i];
  iiifSetStatus('画像を読み込んでいます…（大きな画像は時間がかかります）');
  const got = await iiifProbe(iiifImageCandidates(c));
  iiif.imageUrl = got.url;
  iiif.aspect = (c.width && c.height ? c.width / c.height : got.w / got.h) || 1;
  Object.values(iiif.layers).forEach((l) => { l.img.src = got.url; });
  if (!iiif.loaded || !iiif.center) {
    // 最初は、左の地図の幅の6割ほどの大きさで、地図の中央に置く
    const map = maps.left;
    const mid = map.getCenter();
    iiif.defaultWidthM = Math.min(IIIF_WIDTH_MAX, Math.max(IIIF_WIDTH_MIN, (map.getSize().x * 0.6) / iiifPixelsPerMeter(map.getZoom(), mid.lat)));
    iiif.center = { lat: mid.lat, lng: mid.lng };
    iiif.widthM = iiif.defaultWidthM;
    iiif.rotation = 0;
  }
  iiif.loaded = true;
  iiif.show = { left: true, right: true };
  iiifEl('iiif-meta').innerHTML = iiifMetaHtml();
  iiifSetAttribution(true);
  iiifEnableControls(true);
  iiifRefresh();
  iiifSyncControls();
  iiifSetStatus('読み込みました。地図の上に絵図が重なっています。下の操作で位置を合わせてください。');
  updatePreview();
}

// ===== 出典とメモのコピーに入れる文 =====
function iiifCopyText() {
  if (!iiif.loaded) return '■ 絵図の重ね合わせ（試験機能）\n使っていない（読み込んでいない）\n';
  const p = iiif.preset, m = iiif.meta;
  return '■ 絵図の重ね合わせ（試験機能）\n'
    + `資料名：${p ? p.title : m.label}${p ? `（${p.era}）` : ''}\n`
    + (p ? `公開元：${p.provider}\n利用条件：${p.license}（${p.licenseUrl}）\n原典（目録）：${p.catalogUrl}\n` : '')
    + `IIIF Manifest：${iiif.manifestUrl}\n`
    + `Manifest の記載（所蔵機関・帰属）：${m.attribution || '記載なし（原典の目録で確認）'}\n`
    + `Manifest の記載（利用条件）：${m.license || '記載なし（原典の目録で確認）'}\n`
    + '位置合わせ：手作業による簡易的なもの（精密なジオリファレンスや幾何補正ではない）\n'
    + `  いまの設定：中心 北緯 ${iiif.center.lat.toFixed(5)}・東経 ${iiif.center.lng.toFixed(5)}／横幅 約${iiifFmtWidth(iiif.widthM)}／回転 ${iiif.rotation.toFixed(1)}°／透過率 ${iiif.transparency}%／${iiifShowText()}\n`;
}

// ===== 起動（lowland.js の start() から、地図ができたあとに呼ぶ） =====
async function initIiifOverlay() {
  try {
    iiif.presets = (await (await fetch('data/iiif_presets.json')).json()).presets;
  } catch (err) { console.error(err); }
  const box = iiifEl('iiif-presets');
  box.innerHTML = '';
  iiif.presets.forEach((p) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = p.buttonLabel;
    b.addEventListener('click', () => { iiifEl('iiif-url').value = p.manifestUrl; iiifLoad(); });
    box.appendChild(b);
  });
  iiifCreateLayers();
  iiifBindControls();
  iiifEnableControls(false);
  iiifSyncControls();
  iiifEl('iiif-load').addEventListener('click', iiifLoad);
  iiifEl('iiif-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') iiifLoad(); });
  iiifEl('iiif-canvas').addEventListener('change', (e) => {
    iiifShowCanvas(Number(e.target.value)).catch((err) => iiifSetStatus('読み込めませんでした：' + err.message, true));
  });
}
