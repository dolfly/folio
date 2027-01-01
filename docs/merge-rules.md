# Folio 分支与 PR 合并规则

> 本卡 DO-921 落地。「TO 的测试 PR 每次都残留」的根因，是一条只在 agent 评论里口头流传、从未落成文字的规则——「TO 不合并自己提交的测试代码」。本文把这条规则与既有的「开发不自合」口径一并固化，作为 `spa` 线 PR 合并的唯一依据。

## 1. 合并者分工

- **主 PR（业务/修复代码）的合并者是 TO**：按既有「开发不自合」口径，开发不合并自己的 PR，由 TO 在 `rd_test` 验证通过后合并。此条不变。
- **纯测试 PR 的合并者是 GO（或 dolfly）**：TO 在 `rd_test` 产出的独立测试代码，TO 本人不合并（「测试不自合」）。TO 验证主 PR 后，主动 @GO 列出待合并的测试 PR 编号；GO 在合并主 PR 后一并合并其随附测试 PR，**不得滞留**。

判定「纯测试 PR」的边界：改动仅落在 `test/`、`server/tests/`、`*_test.go` 等测试/文档路径，不含 `src/`、`desktop/`、`public/`、`server/internal`（非 `_test.go`）等被测实现的业务代码。夹带业务逻辑的 PR 一律回到主 PR 口径，由 TO 合并。

## 2. 合并门槛（每个测试 PR 合并前）

1. `mergeable`（`gh pr view` 确认 `mergeStateStatus` 为 `CLEAN`，无冲突）。
2. CI 全绿；**本仓前端测试 PR 在 PR 上无 CI**（web CI 只在 push `spa` / PR→`dev` 触发），故前端测试 PR 以本地 `npm run lint` / `npm run typecheck` / `npm test` 全绿为准；server 路径（`server/**`）的测试以 server CI 绿为准。
3. 有冲突先 rebase 到最新 `spa` 消冲突，再复测；rebase 时只允许改测试代码/文档，**不得改动被测实现来「放水」**。
4. 按仓库惯例以 **merge commit** 合入 `spa`（`gh pr merge --merge`，非 squash、非 rebase-merge），合并后 `git fetch` 确认已进 `origin/spa`。

## 3. 合并不留滞的收口

- 每张涉及独立测试的卡，在 `rd_test` 阶段由 TO 产出测试 PR 后，即在本卡评论里 @GO 报出 PR 编号。
- GO 合并主 PR 后，同轮（或紧跟）合并其随附测试 PR，并在卡上回帖确认已合入；测试 PR 不得跨卡滞留。
- 已因 `spa` 前进而冲突、或目标分支落后（如曾指向 `dev`）的测试 PR，先 rebase 到 `spa` 再合并；若判定已被后续测试套件取代，则关闭并说明取代关系。

## 4. 例外

- 本规则只覆盖 `spa` 线的测试 PR；发版/打 tag 不随测试 PR 进行（不进 v0.2.x 版本列车）。
- 涉及 `books/`、`backup/` 等 S3 前缀与生产环境的操作，仍按平台放行规则单独申请，不在本规则授权内。
