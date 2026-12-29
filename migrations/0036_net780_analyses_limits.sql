-- limits: 候補の線 (tracks) と同じ並びの、点ごとの [制限速度 (0 = 書いていない), 道の名前] か null (JSON)。
-- limits_version: 引いた道路データの版 (R2 `road-limits/index.json`)。版が変わった行・NULL の行は次の回で引き直す。
ALTER TABLE net780_analyses ADD COLUMN limits TEXT;
ALTER TABLE net780_analyses ADD COLUMN limits_version TEXT;
