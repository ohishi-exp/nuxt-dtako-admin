-- 期限のある NET780 の zip。6 時間ごとの cron (relay `runNet780Watch`) が解析のために取ったものだけに付き、
-- 過ぎたら R2 の本体ごと消す。NULL = 消さない (人が保存した・粗利の地図のために取ったもの)。
-- 人が同じ運行を保存し直すと NULL に戻る (relay `upsertNet780Catalog`)。
ALTER TABLE dtako_uploads ADD COLUMN expires_at TEXT;  -- ISO8601 (UTC)
