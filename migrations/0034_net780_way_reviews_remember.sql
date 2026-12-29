-- net780_way_reviews の status に 'remember' (要記憶) を足す。CHECK は後から変えられないので表を作り直す。
-- 種類の検査は relay (net780-review.ts) だけに置く — 種類を足すたびに作り直さなくて済むように。
CREATE TABLE net780_way_reviews_new (
  comp_id TEXT NOT NULL,
  operation_no TEXT NOT NULL,
  button TEXT NOT NULL,           -- '専用' | '高速'
  start TEXT NOT NULL,            -- 押した時刻 (日本時間 YYYY-MM-DD HH:MM:SS)
  status TEXT NOT NULL,           -- confirmed 確認済み / false_positive 誤検知 / remember 要記憶
  note TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT,               -- 付けた人のメール
  reviewed_at TEXT NOT NULL,      -- ISO8601 (UTC)
  PRIMARY KEY (comp_id, operation_no, button, start)
);
INSERT INTO net780_way_reviews_new SELECT comp_id, operation_no, button, start, status, note, reviewed_by, reviewed_at FROM net780_way_reviews;
DROP TABLE net780_way_reviews;
ALTER TABLE net780_way_reviews_new RENAME TO net780_way_reviews;
