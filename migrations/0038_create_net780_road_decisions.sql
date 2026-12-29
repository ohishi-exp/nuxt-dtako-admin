-- 制限速度がどこにも書いていない道を、人が「アウト」か「押してよい」か決めたもの (画面 /way-button-roads と MCP)。
-- 週 1 回の road-limits.yml が、marks の線のうち road の上を走った区間を全国の道路データに取り込む。
-- marks: 決めた時に見ていた印 [{operation_no, button, start}, ...] (JSON)。同じ名前の道の離れた所に新しい印が付いたら、別に決める。
-- net780_way_reviews.approved_at (0037) はこの表に替えたので使わない。
CREATE TABLE net780_road_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  comp_id TEXT NOT NULL,
  road TEXT NOT NULL,
  status TEXT NOT NULL,
  marks TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT NOT NULL
);
CREATE INDEX idx_net780_road_decisions_comp ON net780_road_decisions (comp_id, road);
