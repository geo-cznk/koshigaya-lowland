# ベクトルタイル（Mapbox Vector Tile, .pbf）を読むための小さな部品。
# 追加ライブラリなし（Python の標準機能だけ）で動くように、必要な部分だけを自分で書いている。
# 仕様：https://github.com/mapbox/vector-tile-spec （2.1）
import gzip


def read_varint(buf, pos):
    """可変長整数を1つ読む。(値, 次の位置) を返す"""
    result = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not b & 0x80:
            return result, pos
        shift += 7


def read_fields(buf):
    """protobuf のメッセージを (フィールド番号, 型, 値) の並びにする"""
    pos = 0
    out = []
    while pos < len(buf):
        key, pos = read_varint(buf, pos)
        num, wtype = key >> 3, key & 7
        if wtype == 0:
            val, pos = read_varint(buf, pos)
        elif wtype == 2:
            n, pos = read_varint(buf, pos)
            val = buf[pos:pos + n]
            pos += n
        elif wtype == 1:
            val = buf[pos:pos + 8]
            pos += 8
        elif wtype == 5:
            val = buf[pos:pos + 4]
            pos += 4
        else:
            raise ValueError('未対応の型 %d' % wtype)
        out.append((num, wtype, val))
    return out


def packed_varints(buf):
    pos = 0
    out = []
    while pos < len(buf):
        v, pos = read_varint(buf, pos)
        out.append(v)
    return out


def unzigzag(n):
    return (n >> 1) ^ -(n & 1)


def decode_value(buf):
    import struct
    for num, wtype, val in read_fields(buf):
        if num == 1:
            return val.decode('utf-8')
        if num == 2:
            return struct.unpack('<f', val)[0]
        if num == 3:
            return struct.unpack('<d', val)[0]
        if num in (4, 5):
            return val
        if num == 6:
            return unzigzag(val)
        if num == 7:
            return bool(val)
    return None


def decode_geometry(cmds):
    """ジオメトリの命令列を、点の列（リングまたは線）のリストにする。
    それぞれ {'pts': [(x, y), ...], 'closed': True/False}"""
    parts = []
    cur = None
    x = y = 0
    i = 0
    while i < len(cmds):
        cmd = cmds[i]
        i += 1
        cid, count = cmd & 7, cmd >> 3
        if cid == 7:  # ClosePath
            if cur is not None:
                cur['closed'] = True
            continue
        for _ in range(count):
            x += unzigzag(cmds[i])
            y += unzigzag(cmds[i + 1])
            i += 2
            if cid == 1:  # MoveTo：新しい部品を始める
                cur = {'pts': [(x, y)], 'closed': False}
                parts.append(cur)
            else:         # LineTo
                cur['pts'].append((x, y))
    return parts


def decode_tile(data):
    """タイルのバイト列 → {レイヤー名: {'extent': int, 'features': [ {id, props, type, parts} ]}}"""
    if data[:2] == b'\x1f\x8b':
        data = gzip.decompress(data)
    layers = {}
    for num, _, lbuf in read_fields(data):
        if num != 3:
            continue
        name, extent, keys, values, feats = '', 4096, [], [], []
        for n, _, v in read_fields(lbuf):
            if n == 1:
                name = v.decode('utf-8')
            elif n == 2:
                feats.append(v)
            elif n == 3:
                keys.append(v.decode('utf-8'))
            elif n == 4:
                values.append(decode_value(v))
            elif n == 5:
                extent = v
        features = []
        for fbuf in feats:
            fid, tags, gtype, geom = None, [], 0, []
            for n, _, v in read_fields(fbuf):
                if n == 1:
                    fid = v
                elif n == 2:
                    tags = packed_varints(v)
                elif n == 3:
                    gtype = v
                elif n == 4:
                    geom = packed_varints(v)
            props = {keys[tags[k]]: values[tags[k + 1]] for k in range(0, len(tags), 2)}
            features.append({'id': fid, 'props': props, 'type': gtype, 'parts': decode_geometry(geom)})
        layers[name] = {'extent': extent, 'features': features}
    return layers
