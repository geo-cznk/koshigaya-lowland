# README.md（原本）から、ブラウザで読みやすい readme.html を作る。
# 追加のライブラリは使わない（Python の標準機能だけ）。生成された readme.html は、
# 外部の CDN に頼らない静的な HTML で、ローカルのサーバーでも GitHub Pages でも、そのまま動く。
#
# 使い方（このフォルダの直下で）：
#   python3 -I tools/build_readme.py           README.md から readme.html を作り直す
#   python3 -I tools/build_readme.py --check   readme.html が README.md と食い違っていないか調べる（書き換えない）
#
# README.md を直したら、このスクリプトを実行して readme.html を作り直す。
# readme.html は生成物なので、直接は編集しない（次に生成したときに上書きされる）。
#
# 対応する Markdown の書き方：見出し（# 〜 ######）、表、箇条書き（入れ子も可）、番号付きの箇条書き、
# コードブロック（```）、段落、太字（**）、インラインコード（`）、リンク（[文字](URL)）、
# 文中の https:// で始まる URL（自動でリンクにする）。それ以外の書き方は、そのまま文字として出す。
import argparse
import html
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'README.md')
OUT = os.path.join(ROOT, 'readme.html')

# ===== 文の中の書式（インライン） =====
URL_RE = re.compile(r"https?://[A-Za-z0-9\-._~:/?#\[\]@!$&'*+,;=%()]+")


def inline(text):
    """1行の文を、HTML にする（コード・リンク・太字・URL）"""
    stash = []

    def keep(h):
        stash.append(h)
        return '\x00%d\x00' % (len(stash) - 1)

    # 1. インラインコード：中身はそのまま（記号は無害な文字に直す）
    text = re.sub(r'`([^`]+)`', lambda m: keep('<code>%s</code>' % html.escape(m.group(1))), text)
    # 2. HTML の記号を無害な文字に直す（コードは、すでに退避してある）
    text = html.escape(text, quote=False)
    # 3. リンク [文字](URL)。文字の中のコードは退避済みの印のまま通す
    def link(m):
        label, url = m.group(1), html.unescape(m.group(2))
        return keep('<a href="%s" target="_blank" rel="noopener">%s</a>' % (html.escape(url, quote=True), label))
    text = re.sub(r'\[([^\]]+)\]\(([^)\s]+)\)', link, text)
    # 4. 太字
    text = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', text)
    # 5. 文中の URL を、リンクにする（文末の句読点・閉じ括弧は含めない）
    def bare(m):
        url = m.group(0)
        tail = ''
        while url and url[-1] in '.,;:!?\'*)]':
            # URL の中に対応する開き括弧がある ) だけは、URL の一部として残す
            if url[-1] == ')' and url.count('(') >= url.count(')'):
                break
            tail = url[-1] + tail
            url = url[:-1]
        return keep('<a href="%s" target="_blank" rel="noopener">%s</a>' % (url, url)) + tail
    text = URL_RE.sub(bare, text)
    # 6. 退避したものを戻す（入れ子になっていても戻せるよう、印がなくなるまで繰り返す）
    while '\x00' in text:
        text = re.sub(r'\x00(\d+)\x00', lambda m: stash[int(m.group(1))], text)
    return text


def plain(text):
    """見出しの文字（目次用）：タグを除いた文字だけにする"""
    return html.unescape(re.sub(r'<[^>]+>', '', inline(text)))


# ===== まとまり（ブロック）の読み取り =====
HEADING = re.compile(r'^(#{1,6})\s+(.*?)\s*#*\s*$')
LIST_ITEM = re.compile(r'^(\s*)([-*+]|\d+[.)])\s+(.*)$')
TABLE_SEP = re.compile(r'^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$')


def split_row(line):
    """表の1行を、セルに分ける（` ` で囲んだ中の | では分けない）"""
    line = line.strip()
    if line.startswith('|'):
        line = line[1:]
    if line.endswith('|') and not line.endswith('\\|'):
        line = line[:-1]
    cells, cur, in_code = [], '', False
    for ch in line:
        if ch == '`':
            in_code = not in_code
        if ch == '|' and not in_code:
            cells.append(cur.strip())
            cur = ''
        else:
            cur += ch
    cells.append(cur.strip())
    return cells


def render_list(items):
    """items: [(インデント, 種類 'ul'/'ol', 先頭の番号, 文)]。入れ子の箇条書きを HTML にする"""
    out, stack = [], []   # stack: (インデント, 種類)

    def open_list(indent, kind, number):
        start = ' start="%s"' % number if kind == 'ol' and number != '1' else ''
        out.append('<%s%s>' % (kind, start))
        stack.append((indent, kind))

    for indent, kind, number, text in items:
        while stack and indent < stack[-1][0]:      # 浅くなった：深い方の箇条書きを閉じる
            out.append('</li></%s>' % stack.pop()[1])
        if not stack:
            open_list(indent, kind, number)
        elif indent > stack[-1][0]:                 # 深くなった：直前の項目の中に、入れ子の箇条書きを作る
            open_list(indent, kind, number)
        elif kind == stack[-1][1]:                  # 同じ深さ・同じ種類：前の項目を閉じて、次の項目へ
            out.append('</li>')
        else:                                       # 同じ深さで、種類が変わった：別の箇条書きにする
            out.append('</li></%s>' % stack.pop()[1])
            open_list(indent, kind, number)
        out.append('<li>' + inline(text))
    while stack:
        out.append('</li></%s>' % stack.pop()[1])
    return ''.join(out)


def convert(md):
    """Markdown 全体を、(本文の HTML, 見出しの一覧[(レベル, id, 文字)]) にする"""
    lines = md.replace('\r\n', '\n').split('\n')
    body, heads = [], []
    i = 0
    while i < len(lines):
        line = lines[i]
        # コードブロック
        if line.strip().startswith('```'):
            code = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith('```'):
                code.append(lines[i])
                i += 1
            i += 1
            body.append('<pre><code>%s</code></pre>' % html.escape('\n'.join(code)))
            continue
        if not line.strip():
            i += 1
            continue
        # 見出し
        m = HEADING.match(line)
        if m:
            level = len(m.group(1))
            hid = 'sec-%d' % (len(heads) + 1)
            heads.append((level, hid, plain(m.group(2))))
            body.append('<h%d id="%s">%s</h%d>' % (level, hid, inline(m.group(2)), level))
            i += 1
            continue
        # 表
        if '|' in line and i + 1 < len(lines) and TABLE_SEP.match(lines[i + 1]) and '|' in lines[i + 1]:
            head = split_row(line)
            i += 2
            rows = []
            while i < len(lines) and lines[i].strip() and '|' in lines[i]:
                rows.append(split_row(lines[i]))
                i += 1
            t = ['<div class="table-wrap"><table><thead><tr>']
            t += ['<th>%s</th>' % inline(c) for c in head]
            t.append('</tr></thead><tbody>')
            for r in rows:
                r = (r + [''] * len(head))[:max(len(head), len(r))]
                t.append('<tr>' + ''.join('<td>%s</td>' % inline(c) for c in r) + '</tr>')
            t.append('</tbody></table></div>')
            body.append(''.join(t))
            continue
        # 箇条書き（空行をはさんでも、次が箇条書きなら続ける）
        if LIST_ITEM.match(line):
            items = []
            while i < len(lines):
                m = LIST_ITEM.match(lines[i])
                if m:
                    ind = len(m.group(1).replace('\t', '    '))
                    marker = m.group(2)
                    kind = 'ol' if marker[0].isdigit() else 'ul'
                    items.append((ind, kind, marker.rstrip('.)') if kind == 'ol' else '', m.group(3)))
                    i += 1
                elif lines[i].strip() and lines[i].startswith((' ', '\t')) and items:
                    # 項目の続きの行（字下げされた文）は、前の項目に足す
                    ind, kind, number, text = items[-1]
                    items[-1] = (ind, kind, number, text + ' ' + lines[i].strip())
                    i += 1
                elif not lines[i].strip():
                    j = i
                    while j < len(lines) and not lines[j].strip():
                        j += 1
                    if j < len(lines) and LIST_ITEM.match(lines[j]):
                        i = j
                    else:
                        break
                else:
                    break
            body.append(render_list(items))
            continue
        # 段落（空行までの行を、まとめる）
        para = [line.strip()]
        i += 1
        while i < len(lines) and lines[i].strip() and not (
                HEADING.match(lines[i]) or LIST_ITEM.match(lines[i]) or lines[i].strip().startswith('```')
                or ('|' in lines[i] and i + 1 < len(lines) and TABLE_SEP.match(lines[i + 1]))):
            para.append(lines[i].strip())
            i += 1
        body.append('<p>%s</p>' % inline('\n'.join(para)))
    return '\n'.join(body), heads


def build_toc(heads):
    """目次（見出し2〜4）を、入れ子の箇条書きにする"""
    items = [(lv, hid, text) for lv, hid, text in heads if 2 <= lv <= 4]
    out, stack = [], []
    for lv, hid, text in items:
        while stack and lv < stack[-1]:
            out.append('</li></ol>')
            stack.pop()
        if stack and lv == stack[-1]:
            out.append('</li>')
        elif not stack or lv > stack[-1]:
            out.append('<ol>')
            stack.append(lv)
        out.append('<li><a href="#%s">%s</a>' % (hid, html.escape(text)))
    while stack:
        out.append('</li></ol>')
        stack.pop()
    return ''.join(out)


CSS = '''
:root { color-scheme: light; }
* { box-sizing: border-box; }
html { scroll-behavior: smooth; scroll-padding-top: 12px; }
body { margin: 0; color: #222; background: #fff; font-family: "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic", "YuGothic", "Meiryo", "Noto Sans JP", sans-serif; font-size: 16px; line-height: 1.9; }
.topbar { padding: 8px 16px; background: #2b4a3b; color: #fff; font-size: 0.9rem; line-height: 1.6; }
.topbar a { color: #d7efe0; margin-right: 18px; }
.layout { max-width: 78rem; margin: 0 auto; padding: 8px 16px 48px; display: grid; grid-template-columns: 17rem minmax(0, 1fr); gap: 32px; }
.toc { position: sticky; top: 8px; align-self: start; max-height: calc(100vh - 16px); overflow-y: auto; font-size: 0.82rem; line-height: 1.6; padding: 10px 12px; background: #f4f8f5; border: 1px solid #cfe0d5; border-radius: 6px; }
.toc summary { font-weight: bold; cursor: pointer; font-size: 0.9rem; }
.toc ol { margin: 4px 0; padding-left: 1.1em; list-style: none; }
.toc ol ol { font-size: 0.95em; }
.toc li { margin: 2px 0; }
.toc a { color: #1d4f73; text-decoration: none; }
.toc a:hover { text-decoration: underline; }
main { min-width: 0; max-width: 50rem; }
h1 { font-size: 1.7rem; line-height: 1.4; margin: 16px 0 12px; padding-bottom: 8px; border-bottom: 3px solid #2b4a3b; }
h2 { font-size: 1.4rem; line-height: 1.5; margin: 2.4em 0 0.6em; padding: 4px 10px; background: #e6f0ea; border-left: 6px solid #2b4a3b; }
h3 { font-size: 1.2rem; line-height: 1.5; margin: 2em 0 0.5em; padding-bottom: 3px; border-bottom: 1px solid #b9cdc0; }
h4 { font-size: 1.05rem; line-height: 1.5; margin: 1.6em 0 0.4em; color: #2b4a3b; }
h4::before { content: "▎"; color: #6a9c80; }
p { margin: 0.7em 0; }
ul, ol { margin: 0.5em 0; padding-left: 1.6em; }
li { margin: 0.25em 0; }
li > ul, li > ol { margin: 0.2em 0; }
a { color: #1a5fa0; overflow-wrap: anywhere; }
code { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 0.88em; background: #f0f2f1; padding: 1px 5px; border-radius: 3px; overflow-wrap: anywhere; }
pre { background: #f6f7f6; border: 1px solid #d5dbd7; border-radius: 4px; padding: 10px 14px; overflow-x: auto; line-height: 1.6; }
pre code { background: none; padding: 0; font-size: 0.85rem; overflow-wrap: normal; }
.table-wrap { overflow-x: auto; margin: 1em 0; }
table { border-collapse: collapse; width: 100%; font-size: 0.9rem; line-height: 1.7; }
th, td { border: 1px solid #c8d3cc; padding: 6px 10px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { background: #e6f0ea; white-space: nowrap; }
tbody tr:nth-child(even) { background: #fafcfb; }
strong { font-weight: 700; }
@media (max-width: 900px) {
  .layout { display: block; padding: 8px 12px 40px; }
  .toc { position: static; max-height: none; margin-bottom: 16px; }
  body { font-size: 15.5px; }
  th { white-space: normal; }
}
@media print { .topbar, .toc { display: none; } .layout { display: block; } }
'''


def render_page(md):
    body, heads = convert(md)
    toc = build_toc(heads)
    return '''<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>README（出典・ライセンス・加工方法）</title>
  <!-- このファイルは tools/build_readme.py が README.md から生成したものです。直接は編集しないでください。
       README.md を直したあと、python3 -I tools/build_readme.py で作り直します。 -->
  <style>%s</style>
</head>
<body>
  <div class="topbar">
    <a href="lowland.html">← 沖積低地の集落と村境を読む（WebGIS）に戻る</a>
    <a href="README.md">README.md（元のファイル）</a>
  </div>
  <div class="layout">
    <nav class="toc" aria-label="目次">
      <details open>
        <summary>目次</summary>
        %s
      </details>
    </nav>
    <main>
%s
    </main>
  </div>
</body>
</html>
''' % (CSS, toc, body)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--check', action='store_true', help='readme.html が README.md と食い違っていないか調べる（書き換えない）')
    args = ap.parse_args()
    with open(SRC, encoding='utf-8') as f:
        page = render_page(f.read())
    if args.check:
        current = open(OUT, encoding='utf-8').read() if os.path.exists(OUT) else ''
        if current == page:
            print('readme.html は、README.md と一致しています。')
            return 0
        print('readme.html が古いか、直接編集されています。python3 -I tools/build_readme.py で作り直してください。')
        return 1
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(page)
    print('readme.html を作りました（%d 文字）' % len(page))
    return 0


if __name__ == '__main__':
    sys.exit(main())
