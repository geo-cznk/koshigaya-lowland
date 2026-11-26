// 沖積低地の集落と村境を読む：左右2枚の地図で資料を見比べ、出典をコピーする
// 資料の一覧は data/layers.json、地形分類のコード表は data/landform_codes.json にある。

// ===== 準備：状態（いま何を選んでいるか）をまとめて持つ =====
const state = {
  config: null,        // layers.json の中身
  codes: null,         // landform_codes.json の中身
  layerById: {},       // id → 資料の定義
  current: { left: null, right: null }, // 左右で選んでいる資料の id
  point: null,         // 選んだ地点 { lat, lng }
  vector: { status: 'none', items: [], url: '', message: '' }, // 地形分類ベクトルの結果
  records: {},         // 利用者が書いた個別写真の記録（資料 id ごと）
};

const sides = ['left', 'right'];
const maps = {};        // 左右の Leaflet 地図
const tileLayers = {};  // 左右で今表示しているタイルレイヤー（背景の下敷きを含む）
const markers = {};     // 左右の選択地点マーカー
let syncing = false;    // 左右の同期中は true（無限ループを防ぐ）
let vectorToken = 0;    // 古い問い合わせの結果を捨てるための番号

// HTML に文字を入れるとき、記号を無害な文字に直す
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const link = (l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`;

// ===== 1. 地図を作る =====
function createMap(side) {
  const s = state.config.start;
  const map = L.map('map-' + side, { minZoom: 8, maxZoom: 18 }).setView([s.lat, s.lng], s.zoom);
  maps[side] = map;
  tileLayers[side] = [];
  map.on('zoomend', () => updateZoomStatus(side));
  map.on('click', (e) => selectPoint(e.latlng.lat, e.latlng.lng));
}

// 背景を切り替える。下敷き（underlay）が指定されている資料は、下に現在の地図を敷く
function setLayer(side, id) {
  const def = state.layerById[id];
  tileLayers[side].forEach((t) => maps[side].removeLayer(t));
  tileLayers[side] = [];

  const make = (d, opacity) => L.tileLayer(d.url, {
    tms: !!d.tms,                 // 今昔マップは y が南から数える方式（TMS）
    minZoom: d.minZoom,           // これより遠い拡大率では表示しない
    maxZoom: 18,
    maxNativeZoom: d.maxNativeZoom, // 元のタイルがあるのはここまで。それ以上は拡大して表示
    opacity: opacity ?? 1,
    attribution: d.attribution,
  });

  if (def.underlay) {
    const under = make(state.layerById[def.underlay]);
    under.addTo(maps[side]);
    tileLayers[side].push(under);
  }
  const main = make(def, def.opacity);
  main.addTo(maps[side]);
  tileLayers[side].push(main);

  state.current[side] = id;
  updateZoomStatus(side);
  renderInfo(side);
  renderVector(); // 背景ラスタとの関係の表示が変わる
  updatePreview();
}

// 拡大率が、その資料のタイルの範囲に入っているかを知らせる
function zoomMessage(def, z) {
  if (z < def.minZoom) return `この資料は拡大率${def.minZoom}以上で表示されます（いまは${z}）。もう少し拡大してください。`;
  if (z > def.maxNativeZoom) return `元のタイルは拡大率${def.maxNativeZoom}までです。いまは${z}なので、拡大して引き伸ばした表示です。`;
  return '';
}
function updateZoomStatus(side) {
  const def = state.layerById[state.current[side]];
  document.getElementById('zoom-' + side).textContent = zoomMessage(def, maps[side].getZoom());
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
    body = '<p class="small">地点を選ぶと、この地点の図名などを表示します。</p>';
  } else if (distanceFromPoint(state.point.lat, state.point.lng, sheet.confirmedArea) > sheet.confirmedArea.radiusM) {
    body = `<p class="unchecked">この地点の図名・縮尺・測図年・発行年：<b>未確認</b></p>
      <p class="small">書誌を確認した範囲（${esc(sheet.confirmedArea.label)}）の外です。図歴は地理院の閲覧サービスや今昔マップの図幅表で確認してください。</p>`;
  } else {
    body = `<dl>
      <dt>図名</dt><dd>${esc(sheet.title)}</dd>
      <dt>縮尺</dt><dd>${esc(sheet.scale)}</dd>
      <dt>測図年</dt><dd>${esc(sheet.survey)}</dd>
      <dt>発行年</dt><dd>${esc(sheet.publish)}</dd>
      <dt>修正</dt><dd>${esc(sheet.revision)}</dd>
      <dt>書誌の出所</dt><dd>${esc(sheet.bibliography)}　<a href="${esc(sheet.bibliographyUrl)}" target="_blank" rel="noopener">PDF</a></dd>
    </dl>
    <p class="small warn">${esc(sheet.caveat)}</p>`;
  }
  return `<h4><span class="tag doc">資料の記載</span>この地点の図（タイルセット全体とは別）</h4>${body}`;
}

// 空中写真：個別写真を特定できたときに、利用者が記録する欄
function recordHtml(def) {
  if (def.type !== 'photo') return '';
  const r = state.records[def.id] || {};
  const field = (key, label) =>
    `<label>${label}<br><input type="text" data-record="${def.id}" data-key="${key}" value="${esc(r[key] || '')}"></label><br>`;
  return `<h4><span class="tag user">利用者の記録</span>個別の写真（特定できたときだけ書く）</h4>
    <div class="record">
      <p class="small">上の期間は合成画像の対象期間です。撮影日ではありません。閲覧サービスで元の写真を特定できたら、ここに書きます。</p>
      ${field('agency', '撮影機関')}${field('date', '撮影日')}${field('course', 'コース番号')}${field('number', '写真番号')}${field('url', '閲覧ページのURL')}
    </div>`;
}

function demHtml(def) {
  if (!def.demInfo) return '';
  return `<h4>標高データの情報</h4><dl>
    <dt>元のDEM</dt><dd>${esc(def.demInfo.source)}</dd>
    <dt>解像度</dt><dd>${esc(def.demInfo.resolution)}</dd>
    <dt>色が一周する標高差</dt><dd>${esc(def.demInfo.cycleInterval)}</dd></dl>`;
}

function renderInfo(side) {
  const def = state.layerById[state.current[side]];
  if (!def) return;
  const box = document.getElementById('info-' + side);
  const checks = (def.toCheck || []).map((t) => `<li>${esc(t)}</li>`).join('');
  box.innerHTML = `
    <h3>${side === 'left' ? '左' : '右'}：${esc(def.name)}</h3>
    ${def.warning ? `<p class="warn">${esc(def.warning)}</p>` : ''}
    <h4><span class="tag doc">資料の記載</span>レイヤー全体</h4>
    <dl>
      <dt>年代（幅）</dt><dd>${esc(def.period)}</dd>
      <dt>年代の意味</dt><dd>${esc(def.periodNote)}</dd>
      <dt>配信元</dt><dd>${esc(def.provider)}</dd>
      <dt>タイルURL</dt><dd>${esc(def.url)}</dd>
      <dt>元のタイル</dt><dd>拡大率 ${def.minZoom}〜${def.maxNativeZoom}</dd>
    </dl>
    ${sheetHtml(def)}
    ${demHtml(def)}
    ${recordHtml(def)}
    <h4>原典・凡例・確認先</h4>
    <ul>${(def.links || []).map((l) => `<li>${link(l)}</li>`).join('')}</ul>
    ${checks ? `<h4 class="unchecked">個別に確認が必要な情報（この画面では未確認）</h4><ul>${checks}</ul>` : ''}`;
  box.querySelectorAll('input[data-record]').forEach((input) => {
    input.addEventListener('input', () => {
      const id = input.dataset.record;
      state.records[id] = { ...(state.records[id] || {}), [input.dataset.key]: input.value };
      updatePreview();
    });
  });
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

// 背景のラスタの原典と、ベクトルの原典を比べた説明文
function rasterRelation() {
  const lines = [];
  sides.forEach((side) => {
    const def = state.layerById[state.current[side]];
    if (def.type !== 'landform' || state.vector.status !== 'ok') return;
    const sideName = side === 'left' ? '左' : '右';
    if (!state.vector.items.length) return;
    const same = state.vector.items.every((i) => i.originType === def.originType);
    lines.push(same
      ? `${sideName}の背景（${def.originType}）とベクトルの原典は同じです。`
      : `${sideName}の背景の原典は「${def.originType}」ですが、ベクトルのこの地点の原典は「${[...new Set(state.vector.items.map((i) => i.originType))].join('・')}」です。別の原典の情報として読んでください。`);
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
  const rows = v.items.map((i) => `<tr><td>${esc(i.code)}</td><td>${esc(i.integrated)}</td><td>${esc(i.originType)}</td>
    <td>${esc(i.original)}${i.unsure ? ' <span class="warn">（対応表の読み取りに要確認）</span>' : ''}</td></tr>`).join('');
  const rel = rasterRelation().map((l) => `<p class="small">${esc(l)}</p>`).join('');
  box.innerHTML = `
    <table class="vec"><tr><th>属性コード</th><th>統合凡例</th><th>原典の種類</th><th>原典での分類名</th></tr>${rows}</table>
    <p class="small"><span class="tag doc">ベクトルタイルから</span>面が重なる場合は、すべて表示しています。原典の種類は、コードの桁数（5桁＝土地条件図、7桁＝治水地形分類図）による対応表の読み取りです。取得元：${esc(v.url)}</p>
    ${rel}
    <p class="small">例：統合凡例が「旧河道」でも、原典の分類名が「旧河道（明瞭）」か「（不明瞭）」かで意味が違います。<a href="https://www.gsi.go.jp/bousaichiri/bousaichiri41017.html" target="_blank" rel="noopener">凡例対応表</a>で確認してください。</p>`;
}

// ===== 6. 出典のコピー =====
function recordText(def) {
  if (def.type !== 'photo') return '';
  const r = state.records[def.id] || {};
  const has = ['agency', 'date', 'course', 'number', 'url'].some((k) => r[k]);
  if (!has) return '個別の写真：未特定（上の年代は合成画像の対象期間であり、撮影日ではない）\n';
  return `個別の写真（利用者が閲覧サービスで確認して記入）：撮影機関=${r.agency || '未記入'} / 撮影日=${r.date || '未記入'} / コース番号=${r.course || '未記入'} / 写真番号=${r.number || '未記入'} / 閲覧ページ=${r.url || '未記入'}\n`;
}

function sheetText(def) {
  if (!def.sheetInfo) return '';
  const sheet = state.config.sheets[def.sheetInfo];
  if (!state.point) return '';
  if (distanceFromPoint(state.point.lat, state.point.lng, sheet.confirmedArea) > sheet.confirmedArea.radiusM) {
    return 'この地点の図名・縮尺・測図年・発行年：未確認（書誌を確認した範囲の外）\n';
  }
  return `この地点の図（レイヤー全体の年代幅とは別）：${sheet.title}／縮尺 ${sheet.scale}／${sheet.survey}／${sheet.publish}／修正：${sheet.revision}\n`
    + `  書誌の出所：${sheet.bibliographyUrl}\n  注意：${sheet.caveat}\n`;
}

function sideText(side) {
  const def = state.layerById[state.current[side]];
  const links = (def.links || []).map((l) => `  - ${l.label}：${l.url}`).join('\n');
  const checks = (def.toCheck || []).map((t) => `  - ${t}`).join('\n');
  return `■ ${side === 'left' ? '左' : '右'}の画面\n`
    + `資料名：${def.name}\n`
    + `レイヤー全体の年代幅：${def.period}\n`
    + `年代の意味：${def.periodNote}\n`
    + sheetText(def)
    + recordText(def)
    + `配信元：${def.provider}\n`
    + `タイルURL：${def.url}\n`
    + `原典・確認先：\n${links}\n`
    + (checks ? `この画面では未確認の情報：\n${checks}\n` : '');
}

function vectorText() {
  const v = state.vector;
  if (v.status !== 'ok') return '■ 地形分類（ベクトルタイル）\n取得できていない、または地点が未選択\n';
  if (!v.items.length) return `■ 地形分類（ベクトルタイル）\nこの地点を含む面なし（取得元：${v.url}）\n`;
  const rows = v.items.map((i) => `  - コード${i.code}／統合凡例：${i.integrated}／原典：${i.originType}／原典での分類名：${i.original}${i.unsure ? '（対応表の読み取りに要確認）' : ''}`).join('\n');
  return `■ 地形分類（ベクトルタイルから。背景のラスタとは別の情報源）\n${rows}\n取得元：${v.url}\n凡例対応表：https://www.gsi.go.jp/bousaichiri/bousaichiri41017.html\n${rasterRelation().join('\n')}\n`;
}

function buildCopyText() {
  const p = state.point;
  const today = new Date().toISOString().slice(0, 10);
  const pos = document.getElementById('note-position').value;
  const note = document.getElementById('note-text').value.trim();
  return `【出典メモ：沖積低地の集落と村境を読む】\n`
    + `参照日：${today}\n`
    + `選択地点：${p ? `北緯 ${p.lat.toFixed(5)}、東経 ${p.lng.toFixed(5)}（地図の拡大率 ${maps.left.getZoom()}）` : '未選択'}\n\n`
    + `━━ 資料に記載されていること ━━\n`
    + sideText('left') + '\n' + sideText('right') + '\n' + vectorText() + '\n'
    + `━━ 利用者が地図を見て読み取ったこと（自分の判断） ━━\n`
    + `家並みの位置：${pos || '未記入'}\n`
    + `読み取りと根拠：${note || '未記入'}\n\n`
    + `注意：地図の年代は、家並みが描かれていた時点を示す。集落の成立年代ではない。\n`
    + `出典表記：地理院タイル（国土地理院）／今昔マップ on the web（谷謙二）\n`;
}

function updatePreview() {
  if (!state.config) return;
  document.getElementById('copy-preview').textContent = buildCopyText();
}

async function copySource() {
  const status = document.getElementById('copy-status');
  if (!state.point) { status.textContent = '先に地図をクリックして、地点を選んでください。'; return; }
  const text = buildCopyText();
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = 'コピーしました。メモ帳などに貼り付けて確認してください。';
  } catch (err) {
    // クリップボードが使えない環境では、内容を開いて手でコピーしてもらう
    document.querySelector('#notes-box details').open = true;
    status.textContent = '自動コピーできませんでした。下の内容を選んでコピーしてください。';
  }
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

  // 背景の選択肢を作る（下敷き専用の「標準地図」も選べる）
  sides.forEach((side) => {
    const select = document.getElementById('select-' + side);
    select.innerHTML = state.config.layers.map((l) => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('');
    createMap(side);
    select.value = state.config.start[side];
    select.addEventListener('change', () => setLayer(side, select.value));
  });
  setupSync();
  sides.forEach((side) => setLayer(side, state.config.start[side]));

  document.getElementById('external-links').innerHTML = state.config.externalLinks
    .map((l) => `<li>${link(l)}<br><span class="small">${esc(l.note)}</span></li>`).join('');
  document.getElementById('note-position').addEventListener('change', updatePreview);
  document.getElementById('note-text').addEventListener('input', updatePreview);
  document.getElementById('copy-button').addEventListener('click', copySource);
  updatePreview();
}

start();
