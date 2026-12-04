-- 帰着の判定に「荷を積んだまま途中で寄った」を足す (relay `return-watch.ts`)。
-- 卸していない荷を積んだまま帰着先の営業所に寄り、土日を過ごしてから納めに出る車両を、
-- 帰着として監視を終わらせていた (2026-12-05 の試行で 2 台)。寄っている間だけ
-- stopover_at に時刻を入れ、通知は寄った 1 回だけにする。営業所を離れたら NULL に戻す。
ALTER TABLE return_watches ADD COLUMN stopover_at TEXT;
