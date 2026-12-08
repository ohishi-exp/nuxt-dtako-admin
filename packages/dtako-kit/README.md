# @ohishi-exp/dtako-kit

nuxt-dtako-admin から切り出した、デジタコ (dtako) の運行データを画面に出すための共通部品。
点呼簿アプリ (ohishi-exp/nuxt-tenko-book) が出庫・帰庫を表示するのに使う。

| 種類 | export |
| --- | --- |
| 型 | `Operation` / `OperationListItem` / `OperationsResponse` / `OperationFilter` / `DailyWorkHours` / `DailyHoursFilter` / `DailyHoursResponse` / `WorkTimeItem` / `WorkTimesResponse` |
| 表示 | `formatMinutes` (分 → `H:MM`) / `formatJstClock` (ISO → JST の `HH:MM`) |
| エラー文 | `describeListFailure` と、その土台の `describeCaughtError` / `describeApiError` / `nextStepForStatus` / `describeFetchThrow` / `caughtErrorStatus` |

- 型は手書き。出どころは alc-dtako-worker の Rust の型 (serde の JSON 形)。
- API 呼び出し (`getOperations` 等) と Vue コンポーネントは入れない。呼び出しは各アプリの
  fetch の 1 行で足りる。
- ビルドしない (auth-client と同じく `.ts` をそのまま配る)。consumer の Nuxt / Vite が変換する。

## 使い方

```ini
# .npmrc
@ohishi-exp:registry=https://npm.pkg.github.com
```

```ts
import { describeListFailure, formatJstClock, type OperationListItem } from '@ohishi-exp/dtako-kit'
```

Nuxt の自動 import には乗らないので、明示的に import する。

nuxt-dtako-admin 自身は `file:./packages/dtako-kit` で参照する (publish 版を待たない)。

## publish

`main` への push で `packages/dtako-kit/**` が変わったとき、
`.github/workflows/dtako-kit-publish.yml` が GitHub Packages に publish する。
version は `package.json` の値をそのまま使い、同じ version が既にあれば skip する
— 中身を変えたら `version` を上げる。PR では publish しない。

## テスト

nuxt-dtako-admin の root の vitest (`tests/utils/api-error.test.ts` /
`tests/utils/dtako-kit-format.test.ts`) で回し、`coverage_100.toml` で 100% を gate している。
