-- 帰着予定の「ずっと監視」(relay `return-watch.ts`、北九州・大阪で毎運行登録し直していたため)。
-- keep_watching = 1 の監視は帰着しても ended にせず、帰着の 1 通を送ったうえで「次の出発待ち」
-- (departed_at / stopover_at / 推定を空) に戻して active のまま続ける。解除するまで残る。
ALTER TABLE return_watches ADD COLUMN keep_watching INTEGER NOT NULL DEFAULT 0;
