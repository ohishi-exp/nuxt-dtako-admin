"""全国の幹線道路と制限速度を、0.5 度四方のタイル (JSON) にする。週 1 回 `.github/workflows/road-limits.yml` が流す。

  pip install osmium==4.*
  python build.py <作業フォルダ> <出力フォルダ> [地方 ...]      (人の決めた道: 環境変数 DECISIONS に JSON のパス)

- 道の形: OpenStreetMap (Geofabrik の地方別 .osm.pbf、ODbL)
- 制限速度: 日本道路交通情報センター「交通規制情報」の最高速度 (区間) を加工。書いていない道は OSM の maxspeed、
  どちらにも無ければ 0 (= 分からない。人が判断する)
- 高速・自動車専用道は入れない (relay の `highways.json` が持つ)

出力: `{経度 × 2}_{緯度 × 2}.json` = {"roads": [[制限速度, 出所, 名前, [経度, 緯度, 差分経度, 差分緯度, ...]], ...]} (1e-5 度の整数)
出所: 1 = 警察、2 = OSM。制限が 0 のとき、4 = 人が「アウト」、5 = 人が「押してよい」と
決めた道、3 = 警察のデータに最高速度以外の規制はある道、0 = OSM にしか無い道

人の決めた道 (`[{"road": 名前, "status": "out" | "ok", "tracks": [[[秒, 緯度, 経度, km/h], ...], ...]}]`、古い順) は、制限がどこにも
書いていない道にだけ結合する。repo もログも公開なので、どこを走ったかは出力にもログにも書かない。
"""
import csv
import glob
import json
import math
import os
import sys
import time
import urllib.request
import zipfile
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timedelta, timezone

#: 時間のかかる順 (並列で流すとき、重いものを先に始める)
REGIONS = {
    "chubu": ["niigata", "toyama", "ishikawa", "fukui", "yamanashi", "nagano", "gifu", "shizuoka", "aichi"],
    "kanto": ["ibaraki", "tochigi", "gumma", "saitama", "chiba", "tokyo", "kanagawa", "yamanashi"],
    "kyushu": ["fukuoka", "saga", "nagasaki", "kumamoto", "oita", "miyazaki", "kagoshima", "okinawa"],
    "kansai": ["mie", "shiga", "kyoto", "osaka", "hyogo", "nara", "wakayama"],
    "tohoku": ["aomori", "iwate", "miyagi", "akita", "yamagata", "fukushima"],
    "chugoku": ["tottori", "shimane", "okayama", "hiroshima", "yamaguchi"],
    "hokkaido": ["hokkaido"],
    "shikoku": ["tokushima", "kagawa", "ehime", "kochi"],
}
CLASSES = {"trunk", "primary", "secondary", "tertiary"}
JARTIC = "https://www.jartic.or.jp/d/opendata"
M_PER_DEG = 111_320
CELL = 0.01
#: 規制の線と道がこの距離・向きの差なら同じ道とみなす
NEAR_M, NEAR_DEG = 25, 20
SIMPLIFY_M = 5
#: 走った点からこの距離 (m) までの道を、走っていた道とみなす。relay の `net780-limits.ts` の `NEAR_M` と同じ
ON_ROAD_M = 30
#: relay と同じ: 一般道の警告の線と、これより空いた 2 点の間はどこを走ったか分からない秒数
WARN_KMH, MAX_GAP_SECS = 65, 150
#: 2 点の間の同じ名前の道を拾うときの余白 (度。約 200m)
PAD = 0.002
DECIDED = {"out": 4, "ok": 5}
#: 同じ道が 2 つの地方から来たとき、どちらの出所を採るか (大きいほう)
RANK = {1: 4, 2: 3, 4: 2, 5: 2, 3: 1, 0: 0}
#: 「点・線・面コード」の線
LINE = "2"
#: タイル 1 枚の幅 (1e-5 度)。relay の `net780-limits.ts` の `TILE` と同じ
TILE = 50_000


def retry(what, get):
    """通信の一時的な切れで全体を止めない (2026-12-29 に Network is unreachable で落ちた)。"""
    for wait in (5, 15, 30, 60, None):
        try:
            return get()
        except OSError as e:
            if wait is None:
                raise
            print(f"{what}: {e}。{wait} 秒後にやり直します", flush=True)
            time.sleep(wait)


def download(url, path):
    if not os.path.exists(path):
        retry(url, lambda: urllib.request.urlretrieve(url, path + ".part"))
        os.replace(path + ".part", path)
    return path


def read_json(url):
    with urllib.request.urlopen(url, timeout=60) as r:
        return json.load(r)


def flat(a, b, lat):
    """b - a を m で。"""
    return (b[0] - a[0]) * math.cos(math.radians(lat)) * M_PER_DEG, (b[1] - a[1]) * M_PER_DEG


def read_limits(work, links, region):
    """最高速度 (区間) の線と、それ以外の線の規制を、別々の格子に入れる。時間を限った最高速度は見ない。"""
    csv.field_size_limit(10**9)
    grid = defaultdict(list)
    others = defaultdict(list)
    count = 0
    for pref, link in links.items():
        if pref not in REGIONS[region]:
            continue
        with zipfile.ZipFile(download(JARTIC + link, f"{work}/typeD_{pref}.zip")) as z:
            for name in z.namelist():
                if not name.endswith(".csv"):
                    continue
                with z.open(name) as raw:
                    rows = csv.reader((line.decode("cp932", "replace") for line in raw))
                    head = next(rows)
                    kind, form, speed, where, since = (
                        head.index(c) for c in ("共通規制種別コード", "点・線・面コード", "速度", "規制場所の経度緯度", "規制時間1_開始")
                    )
                    for r in rows:
                        limit = r[kind] == "112" and r[speed].isdigit() and not r[since].strip("0:")
                        if not limit and (r[form] != LINE or r[kind] == "112"):
                            continue
                        try:
                            points = [tuple(map(float, p.split())) for p in r[where].split(";") if p.strip()]
                        except ValueError:
                            continue
                        count += limit
                        for a, b in zip(points, points[1:]):
                            if max(abs(a[0] - b[0]), abs(a[1] - b[1])) > 0.2:
                                continue
                            for x in range(math.floor(min(a[0], b[0]) / CELL), math.floor(max(a[0], b[0]) / CELL) + 1):
                                for y in range(math.floor(min(a[1], b[1]) / CELL), math.floor(max(a[1], b[1]) / CELL) + 1):
                                    (grid if limit else others)[x, y].append((a, b, int(r[speed]) if limit else 1))
    return grid, others, count


def limit_of(line, grid):
    """道の長さの半分以上に同じ制限が付いていれば、その値。"""
    votes = Counter()
    total = 0
    for a, b in zip(line, line[1:]):
        dx, dy = flat(a, b, a[1])
        length = math.hypot(dx, dy)
        total += length
        if length < 1:
            continue
        mid = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
        best = (NEAR_M, 0)
        for p, q, kmh in grid.get((math.floor(mid[0] / CELL), math.floor(mid[1] / CELL)), ()):
            ex, ey = flat(p, q, mid[1])
            size = math.hypot(ex, ey)
            if size < 1 or abs(dx * ey - dy * ex) > length * size * math.sin(math.radians(NEAR_DEG)):
                continue
            ax, ay = flat(mid, p, mid[1])
            t = max(0, min(1, -(ax * ex + ay * ey) / (size * size)))
            d = math.hypot(ax + t * ex, ay + t * ey)
            if d < best[0]:
                best = (d, kmh)
        votes[best[1]] += length
    votes.pop(0, None)
    kmh, length = votes.most_common(1)[0] if votes else (0, 0)
    return kmh if length * 2 >= total else 0


def simplify(line):
    keep, stack = {0, len(line) - 1}, [(0, len(line) - 1)]
    while stack:
        a, b = stack.pop()
        dx, dy = flat(line[a], line[b], line[a][1])
        far, at = 0, 0
        for i in range(a + 1, b):
            x, y = flat(line[a], line[i], line[a][1])
            t = max(0, min(1, (x * dx + y * dy) / (dx * dx + dy * dy or 1)))
            d = math.hypot(x - t * dx, y - t * dy)
            if d > far:
                far, at = d, i
        if far > SIMPLIFY_M:
            keep.add(at)
            stack += [(a, at), (at, b)]
    return [line[i] for i in sorted(keep)]


def distance(p, a, b):
    ax, ay = flat(p, a, p[1])
    ex, ey = flat(a, b, p[1])
    t = max(0, min(1, -(ax * ex + ay * ey) / (ex * ex + ey * ey or 1)))
    return math.hypot(ax + t * ex, ay + t * ey)


def decide(lines, decisions):
    """人の決めた道 → {道の id: 4 か 5}。`lines` = {id: (制限が書いてあるか, 名前, [(経度, 緯度), ...])}。

    同じ名前の道のうち、65km/h を超えた点のある区間と、続けてその道にいた 2 点の間の区間を採る。後の決定が勝つ。
    画面に出す区間 (relay の `net780-roads.ts` の `decidedLines`) と同じ決め方。
    """
    named = defaultdict(list)
    for way, (_, name, _) in lines.items():
        named[name].append(way)
    out = {}
    for d in decisions:
        ways = named.get(d["road"], [])
        for points in d["tracks"]:
            before = None
            for secs, lat, lon, kmh in points:
                p = (lon, lat)
                near = {
                    w
                    for w in ways
                    if min(abs(x - lon) + abs(y - lat) for x, y in lines[w][2]) < 0.5
                    and min(distance(p, a, b) for a, b in zip(lines[w][2], lines[w][2][1:])) <= ON_ROAD_M
                }
                if near and kmh > WARN_KMH:
                    took = set(near)
                    if before and secs - before[0] <= MAX_GAP_SECS:
                        x0, x1 = sorted((lon, before[1][0]))
                        y0, y1 = sorted((lat, before[1][1]))
                        # 点の速度は「前の点からここまでの最高」なので、前の点がいた区間も採る
                        took |= before[2] | {
                            w
                            for w in ways
                            if all(x0 - PAD <= x <= x1 + PAD and y0 - PAD <= y <= y1 + PAD for x, y in lines[w][2])
                        }
                    out.update({w: DECIDED[d["status"]] for w in took if not lines[w][0]})
                before = (secs, p, near) if near else None
    return out


def region_roads(args):
    import osmium

    work, links, region, decisions = args
    pbf = download(f"https://download.geofabrik.de/asia/japan/{region}-latest.osm.pbf", f"{work}/{region}.osm.pbf")
    grid, others, rules = read_limits(work, links, region)
    roads = {}
    lines = {}
    source = Counter()
    for o in osmium.FileProcessor(pbf, osmium.osm.NODE | osmium.osm.WAY).with_locations().with_filter(osmium.filter.KeyFilter("highway")):
        if not o.is_way() or o.tags["highway"] not in CLASSES or o.tags.get("motorroad") == "yes":
            continue
        line = [(n.lon, n.lat) for n in o.nodes if n.location.valid()]
        if len(line) < 2:
            continue
        kmh = limit_of(line, grid)
        osm = o.tags.get("maxspeed", "")
        source_id = 1 if kmh else 2 if osm.isdigit() else 3 if limit_of(line, others) else 0
        source[("無し", "警察", "OSM", "警察に別の規制だけ")[source_id]] += 1
        lines[o.id] = (bool(kmh or osm.isdigit()), o.tags.get("name") or o.tags.get("ref") or "", simplify(line))
        q = [(round(x * 1e5), round(y * 1e5)) for x, y in lines[o.id][2]]
        shape = [*q[0]] + [v for a, b in zip(q, q[1:]) for v in (b[0] - a[0], b[1] - a[1])]
        roads[o.id] = (kmh or (int(osm) if osm.isdigit() else 0), source_id, lines[o.id][1], shape)
    decided = decide(lines, decisions)
    for way, by in decided.items():
        roads[way] = (0, by, *roads[way][2:])
    source["人"] = len(decided)
    print(f"{region}: 規制 {rules} 件、道 {len(roads)} 本 {dict(source)}", flush=True)
    return roads, source["警察"]


def tiles_of(shape):
    x, y = shape[:2]
    out = {(x // TILE, y // TILE)}
    for i in range(2, len(shape), 2):
        x, y = x + shape[i], y + shape[i + 1]
        out.add((x // TILE, y // TILE))
    return out


def main():
    work, out, *only = sys.argv[1:]
    os.makedirs(work, exist_ok=True)
    os.makedirs(out, exist_ok=True)
    index = retry("opendata.json", lambda: read_json(f"{JARTIC}/opendata.json"))
    target = next(t for t in index if t["type"] == "typeD")
    links = {t["link"].rsplit("typeD_", 1)[1][:-4]: t["link"] for t in target["targetList"]}
    unknown = set(links) - {p for prefs in REGIONS.values() for p in prefs}
    if unknown:
        raise SystemExit(f"地方の分からない県があります: {sorted(unknown)}")
    regions = only or list(REGIONS)
    decisions = []
    if os.environ.get("DECISIONS"):
        with open(os.environ["DECISIONS"], encoding="utf8") as f:
            decisions = json.load(f)
    tiles = defaultdict(dict)
    total = police = 0
    with ProcessPoolExecutor(int(os.environ.get("JOBS", "2"))) as pool:
        for roads, limited in pool.map(region_roads, [(work, links, r, decisions) for r in regions]):
            total, police = total + len(roads), police + limited
            for way, road in roads.items():
                # 県境の道は両隣の地方に入っていて、警察の規制は片方の県にしか無い。詳しいほうを残す
                for tile in tiles_of(road[3]):
                    if way not in tiles[tile] or RANK[road[1]] > RANK[tiles[tile][way][1]]:
                        tiles[tile][way] = road
    # 配布の形が変わって中身が痩せたものを、今のデータに上書きしない (2026-12-29 は 90 万本・うち警察 45 万本)
    if not only and (total < 700_000 or police < 350_000):
        raise SystemExit(f"少なすぎます: 道 {total} 本、うち警察の制限 {police} 本")
    for (x, y), roads in tiles.items():
        with open(f"{out}/{x}_{y}.json", "w", encoding="utf8") as f:
            json.dump({"roads": [roads[k] for k in sorted(roads)]}, f, ensure_ascii=False, separators=(",", ":"))
    with open(f"{out}/index.json", "w", encoding="utf8") as f:
        # relay はこの文字が変わったときだけ過去の操作を引き直すので、同じ日の 2 回目でも変わるよう時刻まで入れる
        now = datetime.now(timezone(timedelta(hours=9))).strftime("%Y-%m-%d %H:%M")
        json.dump({"version": f"{now} (規制 {target['targetMonth']})", "roads": total, "police": police}, f, ensure_ascii=False)
    print(f"{target['targetMonth']} の規制、{len(tiles)} 枚、最大 {max(os.path.getsize(p) for p in glob.glob(out + '/*.json')) / 1e6:.1f}MB")


if __name__ == "__main__":
    main()
