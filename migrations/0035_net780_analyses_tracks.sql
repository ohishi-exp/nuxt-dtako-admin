-- tracks: 確認候補の、押してから切るまでに走った線 [{button, start, points: [[秒, 緯度, 経度, km/h], ...]}] (JSON)。
-- 生データの zip は 7 日で消えるので、この部分だけ残す (場所で自動で仕分けるための材料)。
-- NULL の行は次の回で zip (R2 に 7 日) から入れる。済んだ判定 (ways) はそのまま見え続ける。
ALTER TABLE net780_analyses ADD COLUMN tracks TEXT;
