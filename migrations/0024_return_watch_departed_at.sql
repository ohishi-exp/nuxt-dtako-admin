-- 帰着の判定に「一度営業所を離れたか」を足す (relay `return-watch.ts`)。
-- 登録した時点で営業所に停まっている車両 (運行外) が、最初の tick で即「帰着」になって
-- 監視が終わってしまっていた (2026-12-04 の試行で 1 台)。営業所の外で見えた時刻を
-- departed_at に書き、それが入るまでは帰着とみなさない。
ALTER TABLE return_watches ADD COLUMN departed_at TEXT;
