-- net780_way_reviews: 「専用」「高速」の確認候補を人が見た結果 (画面 /way-buttons)。
--
-- 判定 (net780_analyses) とは別の表にする — 判定をやり直しても、人が付けた印は消えない。
-- 操作は 会社・運行NO・ボタン・押した時刻 で決まる。印を外すと行を消す (= 未確認)。何度でも付け直せる。
CREATE TABLE net780_way_reviews (
  comp_id TEXT NOT NULL,
  operation_no TEXT NOT NULL,
  button TEXT NOT NULL,           -- '専用' | '高速'
  start TEXT NOT NULL,            -- 押した時刻 (日本時間 YYYY-MM-DD HH:MM:SS)
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'false_positive')),  -- 確認済み / 誤検知
  note TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT,               -- 付けた人のメール
  reviewed_at TEXT NOT NULL,      -- ISO8601 (UTC)
  PRIMARY KEY (comp_id, operation_no, button, start)
);
