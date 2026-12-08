-- ETC カード追加登録で etc-meisai.jp に「該当する走行が見つかりません」と弾かれた行を、失敗から走行待ちに戻す。
--
-- その日はそのカードで走っていなかった (別のカードを使っていた) だけで、失敗ではない。relay は以後この返事を
-- `no_matching_run` として扱い、run_date / unko_no を消して `waiting_run` に戻す
-- (workers/dtako-scraper-relay/src/etc-card-register-run.ts)。ここはそれより前に `failed` になった行を同じ形に揃える。
-- `failed` は cron が拾わないので、戻さないと次の走行で試し直されない。
UPDATE etc_card_registrations
SET status = 'waiting_run',
    run_date = NULL,
    unko_no = NULL,
    last_error = NULL,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE status = 'failed'
  AND last_error LIKE '%該当する走行が見つかりません%';
