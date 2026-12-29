-- net780_analyses: NET780 の生データ (1 運行) を解析した結果 (relay `net780-analysis.ts`)。
--
-- 6 時間ごとの cron (relay `net780-watch.ts`) が、終わった運行ごとに 1 行書く。生データの zip は
-- R2 (dtako_uploads が目録) に残るので、この表は消えても作り直せる。
-- **行は comp_id で区切る** (画面の口は viewer 認可で決まった comp しか読まない)。
CREATE TABLE net780_analyses (
  operation_no TEXT PRIMARY KEY,  -- 運行NO (22 桁)
  comp_id TEXT NOT NULL,
  driver_cds TEXT NOT NULL,       -- 対象乗務員CD (JSON 配列。2 人乗務は 2 つ)
  started_at TEXT NOT NULL,       -- 出庫 (日本時間 YYYY-MM-DD HH:MM:SS)
  ended_at TEXT NOT NULL,         -- 帰庫 (同上)
  ways TEXT,                      -- 「専用」「高速」の判定 (JSON)。NULL = まだ解析できていない
  origin TEXT,                    -- 車載器の記録そのままの区間 (JSON)。編集された行と比べるために残す
  attempts INTEGER NOT NULL,      -- 試した回数。取れない運行を永遠に試し続けないため
  error TEXT,                     -- 最後の失敗の理由 (成功したら NULL)
  updated_at TEXT NOT NULL        -- ISO8601 (UTC)
);

CREATE INDEX idx_net780_analyses_comp_started ON net780_analyses (comp_id, started_at);
