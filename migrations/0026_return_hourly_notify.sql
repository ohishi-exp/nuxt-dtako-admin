-- 帰着予定の「今日だけ 1 時間ごとに一覧を送る」(relay `return-watch.ts`、オーナー指示 2026-12-05)。
-- 会社ごとに 1 行。until_date (JST の yyyy-mm-dd) がその日のあいだだけ、10 分 tick が
-- 1 時間に 1 通 (JST の時が変わった最初の tick) 毎朝と同じ一覧を送る。日付が変われば自然に止まる。
-- last_sent_at は最後に送った時刻 (同じ時に 2 通送らないため)。
CREATE TABLE return_hourly_notify (
  comp_id TEXT PRIMARY KEY,
  until_date TEXT,
  last_sent_at TEXT
);
