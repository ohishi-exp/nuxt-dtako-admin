-- 「今日だけ 1 時間ごと」を会社ごとから監視 1 台ごとに変える (オーナー指示 2026-12-05「1台ずつにして」)。
-- hourly_until: この日 (JST の yyyy-mm-dd) のあいだだけ、その車両 1 台の 1 通を毎時送る。日付が変われば止まる。
-- hourly_sent_at: 最後に送った時刻 (同じ時に 2 通送らないため)。
-- 会社ごとの表 (0026) は使わなくなったので消す。
ALTER TABLE return_watches ADD COLUMN hourly_until TEXT;
ALTER TABLE return_watches ADD COLUMN hourly_sent_at TEXT;
DROP TABLE return_hourly_notify;
