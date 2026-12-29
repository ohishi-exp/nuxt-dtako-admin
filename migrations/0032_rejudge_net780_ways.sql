-- 「専用」「高速」の判定と道路データを直したので、済んだ運行も次の回で判定し直す。
-- zip は R2 に 7 日残っているので、theearth には取りに行かない。
UPDATE net780_analyses SET ways = NULL, attempts = 0;
