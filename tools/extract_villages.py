# CODH「幕末期近世村領域データセット」のベクトルタイル(.pbf)から、越谷周辺の「村境」だけを
# GeoJSON（線）として取り出して、data/villages_koshigaya.geojson に書き出す。
#
# 使い方（このフォルダの直下で）：
#   python3 -I tools/extract_villages.py --cache <タイルを保存する空のフォルダ>
#
# 考え方：
#   タイルの中の村は「面（ポリゴン）」で入っている。面の輪郭をそのまま描くと、
#     ・タイルの切れ目（余白の端で切られた線）
#     ・同じ村の中の農業集落どうしの境
#   まで線になってしまう。そこで面の輪郭を「辺」に分けて、
#     1. 辺のすぐ近く（約6 m以内）に、向きがほぼ同じ【別の村】の辺があれば、その辺を村境とする
#        （タイルごとの座標の丸めで、隣り合う村の頂点が数 m ずれるため、完全一致ではなく近さで判定する）
#        すぐ近くにあるのが同じ村の別の面なら、村の内側の境なので捨てる
#     2. 同じ境が両側の村から二重に出てくるので、村のidが小さい側の辺だけを使う
#     3. 辺を、タイル本体の範囲（余白を除いた範囲）で切り取る → 余白の端の線は消える
#     4. 隣のタイルとの継ぎ目は、近い端点をつないで1本の線にする
#   という手順で、村境だけの線を作る。
import argparse
import datetime
import json
import math
import os
import sys
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mvt  # 同じフォルダの mvt.py（タイルの読み取り）

TILE_URL = 'https://geoshape.ex.nii.ac.jp/av/tile/{z}/{x}/{y}.pbf'
ZOOM = 15
# 取り出す範囲（経度の西端, 緯度の南端, 経度の東端, 緯度の北端）。越谷市全域と、隣接する地域の一部が入る広さ
# （最初の版は、越谷中心部だけの 139.765, 35.870, 139.815, 35.925）
BBOX = (139.70, 35.82, 139.88, 35.97)
TOL = 4e-5  # この距離（約4 m）以内の端点は同じ点とみなす（タイルごとの座標の丸め誤差を吸収）
NEAR = 25   # タイル内の座標（4096分割）で、25以内（約6 m）なら「同じ位置の辺」とみなす
GRID = 128  # 近くの辺を探すための、タイル内の区画の大きさ


def tile_of(lng, lat, z):
    n = 2 ** z
    x = int((lng + 180) / 360 * n)
    y = int((1 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2 * n)
    return x, y


def to_lnglat(z, x, y, px, py, extent):
    n = 2 ** z
    fx, fy = (x + px / extent) / n, (y + py / extent) / n
    return fx * 360 - 180, math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * fy))))


def fetch_tile(cache, z, x, y):
    path = os.path.join(cache, '%d_%d_%d.pbf' % (z, x, y))
    if not os.path.exists(path):
        req = urllib.request.Request(TILE_URL.format(z=z, x=x, y=y), headers={'User-Agent': 'class-project (rekishi-jouhougaku)'})
        with urllib.request.urlopen(req, timeout=60) as res:
            data = res.read()
        with open(path, 'wb') as f:
            f.write(data)
        time.sleep(0.2)  # 相手のサーバーに負担をかけないよう、少し待つ
    with open(path, 'rb') as f:
        return f.read()


def seg_dist(p, a, b):
    """点 p から線分 a-b までの距離"""
    dx, dy = b[0] - a[0], b[1] - a[1]
    t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)
    t = max(0.0, min(1.0, t))
    return math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))


def build_grid(edges):
    """辺を、タイル内の区画ごとに分けて入れておく（近くの辺を速く探すため）"""
    grid = {}
    for k, (_, a, b, _) in enumerate(edges):
        for i in range(int((min(a[0], b[0]) - NEAR) // GRID), int((max(a[0], b[0]) + NEAR) // GRID) + 1):
            for j in range(int((min(a[1], b[1]) - NEAR) // GRID), int((max(a[1], b[1]) + NEAR) // GRID) + 1):
                grid.setdefault((i, j), []).append(k)
    return grid


def nearest_other(edges, grid, edge):
    """この辺のすぐ近くにある、向きがほぼ同じ【別の面】の辺のうち、いちばん近いものの村idを返す"""
    vid, a, b, fi = edge
    mid = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
    la = math.hypot(b[0] - a[0], b[1] - a[1])
    best, best_vid = NEAR + 1, None
    for k in grid.get((int(mid[0] // GRID), int(mid[1] // GRID)), []):
        v2, c, d, fj = edges[k]
        if fj == fi:
            continue
        lc = math.hypot(d[0] - c[0], d[1] - c[1])
        cos = abs((b[0] - a[0]) * (d[0] - c[0]) + (b[1] - a[1]) * (d[1] - c[1])) / (la * lc)
        if cos < 0.8:  # 向きが違う辺（角で近づいただけ）は無視
            continue
        dist = seg_dist(mid, c, d)
        if dist < best:
            best, best_vid = dist, v2
    return best_vid if best <= NEAR else None


def clip_segment(p, q, lo, hi):
    """線分 p-q を正方形 [lo,hi]² で切り取る（Liang-Barsky 法）。外側なら None"""
    (x0, y0), (x1, y1) = p, q
    dx, dy = x1 - x0, y1 - y0
    t0, t1 = 0.0, 1.0
    for pp, qq in ((-dx, x0 - lo), (dx, hi - x0), (-dy, y0 - lo), (dy, hi - y0)):
        if pp == 0:
            if qq < 0:
                return None
        else:
            r = qq / pp
            if pp < 0:
                if r > t1:
                    return None
                t0 = max(t0, r)
            else:
                if r < t0:
                    return None
                t1 = min(t1, r)
    return (x0 + t0 * dx, y0 + t0 * dy), (x0 + t1 * dx, y0 + t1 * dy)


class Nodes:
    """近い点を同じ点にまとめる箱"""
    def __init__(self):
        self.pts, self.cells = [], {}

    def get(self, lng, lat):
        cx, cy = int(lng / TOL), int(lat / TOL)
        for i in (cx - 1, cx, cx + 1):
            for j in (cy - 1, cy, cy + 1):
                for k in self.cells.get((i, j), []):
                    if abs(self.pts[k][0] - lng) <= TOL and abs(self.pts[k][1] - lat) <= TOL:
                        return k
        self.pts.append((lng, lat))
        self.cells.setdefault((cx, cy), []).append(len(self.pts) - 1)
        return len(self.pts) - 1


def metres(a, b):
    return math.hypot((a[0] - b[0]) * 111320 * math.cos(math.radians(a[1])), (a[1] - b[1]) * 110540)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--cache', required=True, help='タイルを保存するフォルダ（授業のフォルダの外の、空のフォルダ）')
    ap.add_argument('--out', default='data/villages_koshigaya.geojson')
    args = ap.parse_args()
    os.makedirs(args.cache, exist_ok=True)

    x0, y1 = tile_of(BBOX[0], BBOX[1], ZOOM)  # 西端・南端
    x1, y0 = tile_of(BBOX[2], BBOX[3], ZOOM)  # 東端・北端
    villages = {}   # vid → 村の情報
    segments = []   # (点a, 点b, 村のid2つ)  経緯度
    stats = {'tiles': 0, 'internal': 0, 'outer': 0, 'shared': 0}

    for x in range(x0, x1 + 1):
        for y in range(y0, y1 + 1):
            layer = mvt.decode_tile(fetch_tile(args.cache, ZOOM, x, y)).get('av')
            stats['tiles'] += 1
            if not layer:
                continue
            ext = layer['extent']
            # 全部の辺を集める（村id、始点、終点、どの面の辺か）
            edges = []
            for fi, f in enumerate(layer['features']):
                vid = f['props']['vid']
                villages.setdefault(vid, {k: f['props'].get(k) for k in ('mura_name', 'mura_yomi', 'gun_name', 'kuni_name', 'kokudaka', 'ryobun')})
                for part in f['parts']:
                    pts = part['pts']
                    for i in range(len(pts)):
                        a, b = pts[i], pts[(i + 1) % len(pts)]  # 輪を閉じる
                        if a != b:
                            edges.append((vid, a, b, fi))
            grid = build_grid(edges)
            for vid, a, b, fi in edges:
                near = nearest_other(edges, grid, (vid, a, b, fi))
                if near is None:
                    stats['outer'] += 1       # 近くに別の面の辺がない（隣の村のデータがない）
                    continue
                if near == vid:
                    stats['internal'] += 1    # 同じ村の別の面との境（村の内側）
                    continue
                if vid > near:
                    continue                  # 同じ境は、idが小さい村の側の辺だけを使う
                vids = {vid, near}
                clipped = clip_segment(a, b, 0, ext)  # タイル本体の範囲だけ残す（余白の端の線が消える）
                if not clipped:
                    continue
                (ax, ay), (bx, by) = clipped
                if (ax == ext and bx == ext) or (ay == ext and by == ext):
                    continue  # 隣のタイルと二重にならないよう、東端・南端に沿う線は捨てる
                pa, pb = to_lnglat(ZOOM, x, y, ax, ay, ext), to_lnglat(ZOOM, x, y, bx, by, ext)
                mx, my = (pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2
                if not (BBOX[0] <= mx <= BBOX[2] and BBOX[1] <= my <= BBOX[3]):
                    continue
                stats['shared'] += 1
                segments.append((pa, pb, tuple(sorted(vids))))

    # 村の組（2村）ごとに、辺をつないで1本ずつの線（区間）にする
    nodes = Nodes()
    by_pair = {}
    for pa, pb, pair in segments:
        ia, ib = nodes.get(*pa), nodes.get(*pb)
        if ia != ib:
            by_pair.setdefault(pair, set()).add((min(ia, ib), max(ia, ib)))

    features = []
    for pair, es in sorted(by_pair.items()):
        adj = {}
        for a, b in es:
            adj.setdefault(a, []).append(b)
            adj.setdefault(b, []).append(a)
        used = set()
        chains = []

        def walk(start):
            line = [start]
            cur = start
            while True:
                nxt = None
                for n in adj[cur]:
                    if (min(cur, n), max(cur, n)) not in used:
                        nxt = n
                        break
                if nxt is None:
                    return line
                used.add((min(cur, nxt), max(cur, nxt)))
                line.append(nxt)
                cur = nxt
                if len(adj[cur]) != 2:  # 枝分かれ・行き止まりで区切る
                    return line
        # まず端点（つながりが2本でない点）から、次に輪になっている部分を
        for n in sorted(adj, key=lambda k: nodes.pts[k]):
            if len(adj[n]) != 2:
                while any((min(n, m), max(n, m)) not in used for m in adj[n]):
                    chains.append(walk(n))
        for n in sorted(adj, key=lambda k: nodes.pts[k]):
            while any((min(n, m), max(n, m)) not in used for m in adj[n]):
                chains.append(walk(n))
        chains.sort(key=lambda c: -len(c))
        for k, chain in enumerate(chains, 1):
            coords = [[round(nodes.pts[i][0], 6), round(nodes.pts[i][1], 6)] for i in chain]
            length = sum(metres(coords[i], coords[i + 1]) for i in range(len(coords) - 1))
            features.append({
                'type': 'Feature',
                'properties': {
                    'id': '%s-%s-%d' % (pair[0], pair[1], k),
                    'villages': list(pair),
                    'names': [villages[p]['mura_name'] for p in pair],
                    'length_m': round(length),
                },
                'geometry': {'type': 'LineString', 'coordinates': coords},
            })

    used_ids = {v for f in features for v in f['properties']['villages']}
    out = {
        'type': 'FeatureCollection',
        'source': {
            'dataset': '幕末期近世村領域データセット（CODH作成）「幕末期近世村領域データ」（本田謙一氏）を加工',
            'license': 'CC BY-SA 4.0',
            'tiles': TILE_URL + '（拡大率%d、レイヤー av）' % ZOOM,
            'bbox': list(BBOX),
            'extracted': datetime.date.today().isoformat(),
            'method': '拡大率15のタイルから、隣り合う2つの異なる村の面が約6 m以内で重なる辺だけを抽出し、タイル本体の範囲で切り取って、約4 m以内の端点をつないで線化（同じ村の内側の境、隣の村のデータがない辺、タイルの切れ目の線は除外。線は抽出範囲の端で途切れる。村ごとに頂点が数 m ずれるため、三叉路などで線の端が数 m ずれることがある）',
            'shapeOrigin': '2015年の農業集落境界から推定した形。幕末当時の境界とは異なる可能性あり（データセット公式ページの注記）',
        },
        'villages': {v: villages[v] for v in sorted(used_ids)},
        'features': features,
    }
    os.makedirs(os.path.dirname(args.out) or '.', exist_ok=True)
    with open(args.out, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, separators=(',', ':'))
    print('タイル数', stats['tiles'], '／ 辺の数', stats)
    for ft in features:
        p = ft['properties']
        print(p['id'], p['names'], p['length_m'], 'm', len(ft['geometry']['coordinates']), '点')


if __name__ == '__main__':
    main()
