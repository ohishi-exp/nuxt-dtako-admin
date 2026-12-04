-- 監視対象車両の営業所への帰着予定 (relay `return-watch.ts`)。
--
-- return_watches: 監視対象 1 台 = 1 行。画面が登録し、relay の 10 分 tick が ETA を書き、
--   営業所に戻ったら status を 'ended' にする。**行は comp_id で区切る** (画面の口は
--   viewer 認可で決まった comp しか読まない)。同じ車両の active は 1 行だけ。
-- return_vehicle_snapshots: tick が theearth から取った車輌動態の最新 (会社ごとに 1 行の JSON)。
--   画面の口は tick と別の DO インスタンスに届くため、DO storage ではなく D1 に置く。
--   1 tick 1 行の上書きで、車両ごとに行を持たない (書き込み回数を増やさない)。
-- return_area_points: 一番星の卸地 (地域N) → 座標 (国土地理院)。引けなかった地域も
--   lat/lng NULL で覚え、毎 tick 叩き直さない。
CREATE TABLE return_watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comp_id TEXT NOT NULL,
  vehicle_cd TEXT NOT NULL,       -- theearth の VehicleCD
  vehicle_name TEXT,
  driver_code TEXT,               -- 登録時の乗務員CD (表示用)
  driver_name TEXT,
  depot_key TEXT NOT NULL,        -- relay `RETURN_DEPOTS` のキー
  status TEXT NOT NULL,           -- 'active' | 'ended' | 'cancelled'
  created_at TEXT NOT NULL,       -- ISO8601 (UTC)
  ended_at TEXT,
  eta_json TEXT,                  -- 直近の推定 (`ReturnEta` の JSON)
  eta_date TEXT,                  -- 直近の推定の日付 (JST yyyy-mm-dd)
  prev_eta_date TEXT,             -- 日付が変わる前の値 (変更の通知用)
  eta_updated_at TEXT
);
CREATE UNIQUE INDEX return_watches_active_vehicle
  ON return_watches (comp_id, vehicle_cd) WHERE status = 'active';
CREATE INDEX return_watches_comp_status ON return_watches (comp_id, status);

CREATE TABLE return_vehicle_snapshots (
  comp_id TEXT PRIMARY KEY,
  vehicles_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE return_area_points (
  area_name TEXT PRIMARY KEY,
  lat REAL,
  lng REAL,
  fetched_at TEXT NOT NULL
);
