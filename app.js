// ===== 左側：IIIF の絵図を表示する =====

// マニフェスト（IIIF の「目次」のようなJSON）から、1枚目の画像の情報URLを取り出す
// IIIF にはバージョン2と3があり、JSON の形が違うので両方に対応する
function getFirstImageInfoUrl(manifest) {
  let service;
  if (manifest.sequences) {
    // バージョン2：sequences → canvases → images → resource → service
    service = manifest.sequences[0].canvases[0].images[0].resource.service;
  } else if (manifest.items) {
    // バージョン3：items → items → items → body → service
    service = manifest.items[0].items[0].items[0].body.service;
  }
  if (Array.isArray(service)) service = service[0]; // 配列なら先頭を使う
  const id = service && (service['@id'] || service.id);
  if (!id) throw new Error('マニフェストから画像のURLが見つかりませんでした');
  // 画像サーバーの「info.json」を OpenSeadragon に渡すと、タイル画像を自動で読んでくれる
  return id.replace(/\/$/, '') + '/info.json';
}

// IIIF のラベルは文字列・配列・{ja:[...]} など形がいろいろなので、文字列にそろえる
function labelToText(label) {
  if (!label) return '';
  if (typeof label === 'string') return label;
  if (Array.isArray(label)) return label.map(labelToText).join(' ');
  if (label['@value']) return label['@value'];
  const first = Object.values(label)[0]; // v3: {"ja": ["…"]} の形
  return labelToText(first);
}

// 回転ボタン・スライダーと、絵図ビューアをつなぐ
function setupRotation(viewer) {
  const slider = document.getElementById('rotate-slider');
  const label = document.getElementById('rotate-label');

  // 角度を 0〜359 にそろえる（-15 → 345、375 → 15）
  const normalize = (deg) => ((deg % 360) + 360) % 360;

  // 絵図を指定の角度にする
  const rotateTo = (deg) => viewer.viewport.setRotation(normalize(deg));

  // 絵図が回ったら（ボタン、スライダー、キーボードのどれでも）、表示を合わせる
  viewer.addHandler('rotate', () => {
    const deg = Math.round(normalize(viewer.viewport.getRotation()));
    slider.value = deg;
    label.textContent = deg + '°';
  });

  document.getElementById('rotate-left').addEventListener('click', () => {
    rotateTo(viewer.viewport.getRotation() - 15);
  });
  document.getElementById('rotate-right').addEventListener('click', () => {
    rotateTo(viewer.viewport.getRotation() + 15);
  });
  slider.addEventListener('input', () => rotateTo(Number(slider.value)));
  document.getElementById('rotate-reset').addEventListener('click', () => rotateTo(0));
}

async function showPicture() {
  const info = document.getElementById('picture-info');
  try {
    // 1. 設定ファイルを読む
    const sources = await (await fetch('data/sources.json')).json();

    // 2. マニフェストを読む（他のサイトから読むので、相手が許可していないとここで失敗する＝CORS）
    const res = await fetch(sources.picture.manifest);
    if (!res.ok) throw new Error('マニフェストの取得に失敗しました（' + res.status + '）');
    const manifest = await res.json();

    // 3. OpenSeadragon で表示する
    const viewer = OpenSeadragon({
      id: 'picture-viewer',
      prefixUrl: 'https://cdn.jsdelivr.net/npm/openseadragon@4.1.1/build/openseadragon/images/',
      tileSources: getFirstImageInfoUrl(manifest),
    });
    setupRotation(viewer);

    // 4. 確認用に、タイトルと権利表記を絵図の下に出す（結果はコンソールにも出す）
    console.log('manifest:', manifest);
    const title = labelToText(manifest.label);
    const attribution = labelToText(manifest.attribution || manifest.requiredStatement?.value);
    info.textContent = title + (attribution ? '　出典：' + attribution : '');
  } catch (err) {
    // 失敗したら、原因の手がかりを画面に出す
    console.error(err);
    info.textContent = '絵図を表示できませんでした：' + err.message;
  }
}

showPicture();

// ===== 右側：地理院地図を表示する =====

// 地図を作る。'map-viewer' は index.html の <div id="map-viewer"> のこと
// setView([緯度, 経度], 拡大率) で最初に見る場所を決める（ここでは埼玉県行田市の忍城あたり）
const map = L.map('map-viewer').setView([36.1385, 139.458], 15);

// 地理院タイル（標準地図）を重ねる
// {z}=拡大率、{x}{y}=タイルの位置。Leaflet が見えている範囲に合わせて自動で入れてくれる
L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png', {
  attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank">地理院タイル</a>（国土地理院）',
  maxZoom: 18, // 標準地図は拡大率18まで
}).addTo(map);
