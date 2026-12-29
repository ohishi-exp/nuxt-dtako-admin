-- approved_at: 「要記憶」「誤検知」の道を、人と Claude が地図で確かめて承認した時刻 (MCP `approve_way_button_roads`)。
-- 週 1 回の road-limits.yml は、承認した印だけを全国の道路データに結合する。印を付け替えると NULL に戻る。
ALTER TABLE net780_way_reviews ADD COLUMN approved_at TEXT;
