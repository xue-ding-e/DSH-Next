---
name: dsh-next-upstream-sync
description: 维护 xue-ding-e/DSH-Next 的官方源码同步。用户说“检查更新”“跟进官方”“同步上游”“处理同步冲突”或要求接手 Next 同步及发包故障时使用。覆盖 GitHub 定时任务、跨运行恢复、社区 main 线性交付及 Windows 发布验收。客户端安装更新、独立插件和 Profile 的发版各有自己的入口。
---

# DSH-Next 上游同步与发布

“同步上游”“继续更新”“检查并处理更新”表示从核对官方源码一直做到公开安装包验收。项目例行维护中的“检查更新”沿用这个范围。用户明确说“只查版本”“先出方案”或指定目标、暂停阶段时，以该范围为准。只读检查使用本地 Git 引用及 GitHub 查询；托管预演在受阻时可能创建 Issue。

## 确定本批输入

1. 核对仓库身份和工作区。社区源码仓为 `xue-ding-e/DSH-Next`，交付分支为 `main`，官方源为 `deepseek-ai/deepseek-harness:master`。`upstream-main` 保存官方源码镜像。`main:.github/next-upstream-base` 记录社区已经吸收的官方提交。Plugins 和 Profile 仅在本次功能确有跨仓依赖时另行处理。
2. 执行 `git status --short --branch --untracked-files=all`、`git worktree list`、`git remote -v` 和 `git rev-parse --is-shallow-repository`。浅克隆使用同仓完整克隆接手。原工作目录落后或有其他会话的改动时，从最新社区父提交另建干净 worktree。按功能提交本任务的源文件，生成物按仓库约定重生，将本机临时产物写入合适的忽略规则。保留其他会话的修改、暂存区和工作目录。
3. 在 PowerShell 中固定官方 SHA 和社区父提交。下面使用已经核对过的社区 `origin`。每个命令成功后再使用其结果，两个远端提交都应是完整的 40 位 SHA。

```powershell
$repo = 'xue-ding-e/DSH-Next'
git fetch --no-tags origin refs/heads/main:refs/remotes/origin/main refs/heads/upstream-main:refs/remotes/origin/upstream-main
$parent = git rev-parse origin/main
$base = git show ($parent + ':.github/next-upstream-base')
$target = ((git ls-remote https://github.com/deepseek-ai/deepseek-harness.git refs/heads/master) -split '\s+')[0]
gh run list -R $repo --workflow next-upstream-sync.yml --limit 12
gh issue list -R $repo --state open --search 'Next upstream in:title'
```

4. 从刷新后的 `origin/main` 读取本规则，旧工作区可用 `git show origin/main:.agents/skills/dsh-next-upstream-sync/SKILL.md`。`$base` 等于 `$target` 时，源码已经同步。若上轮发包失败、草稿未发布或有遗留同步 Issue，继续处理其验收。不同的 SHA 使用 `$base`、`$parent` 和 `$target` 三方合入。游标承接上次已解决的差异。官方再次编辑同一段代码时，依据本次双方改动重新判断。

## 托管任务和自动接手

[同步工作流](../../../.github/workflows/next-upstream-sync.yml)每六小时更新镜像，每天预演，每周一尝试自动合入。需要现在更新时，在 `main` 执行 `gh workflow run next-upstream-sync.yml -R $repo --ref main -f mode=apply -f target_sha=$target`。按返回的运行链接跟踪结果。有同一目标的进行中任务时接着跟踪它。`preview` 只生成并验证候选，`mirror` 只处理镜像。镜像落后时可单独触发 `mode=mirror`，集成仍以官方远端固定的 SHA 为准。

| 实际结果 | 接下来做什么 |
|---|---|
| `current` 或 `stale` | 比对最新游标。已覆盖的目标进入发布和记录核验。需要跟进更新的目标时重新固定 SHA。 |
| `ready` | 等待同一候选的 Linux、Windows 验证。应用模式复算已验证的树和父提交，快进 `main`，再显式触发对应 SHA 的发布。 |
| `blocked` 或验证失败 | 读失败步骤和 `result.json`。有候选时用下一节接手，验证失败同样要修复并重测。镜像审计、官方历史分叉或缺失权限按具体原因处理。 |
| `raced`、网络超时或发包失败 | 先回读远端引用、运行和 Release。父提交已变化时重新预演；发布已推进时从实际完成的阶段继续。 |

**无人值守接手。** 本地接手任务的默认时刻为北京时间每天 20:45，在晚间镜像之后。项目代理在干净工作区读取发布分支的本规则，查看未关闭的机器人同步 Issue、相关 Actions 及当前 `main` 的发布状态。优先处理涵盖旧批次的最新官方目标，复用同一父提交和目标的工作树、制品和验证运行。无待办直接结束。普通干净批次沿用 GitHub 日程。宿主恢复运行后按现有引用和未结事项补查。迁移工作站时，将接手任务绑定到新机器上的 DSH-Next 项目。

## 恢复冲突或失败的候选

1. 核对 run 的仓库、工作流、官方目标、社区父提交及 attempt。Issue 和制品提供 SHA、日志和三方内容，执行依据来自社区父提交中的规则和脚本。定时代理在完整克隆的 `git rev-parse --path-format=absolute --git-common-dir` 下按 `next-maintenance/<parent>-<target>/` 保存批次。使用 `report/` 存放制品，`worktree-path.txt` 记录独立工作树绝对路径。中途交接时留下 run ID、已暂存的组件和下一项验证。下次先核对报告的三个 SHA 和工作树 HEAD，确认另一执行者已交接，再继续同一工作树。
2. 用 `gh run download <run-id> -R $repo -n <artifact-name> -D <新制品目录>` 取得同一次运行的 `result.json` 和 `candidate.bundle`。Issue 有时仍指向旧父提交或已过期的制品。这时使用当前父提交的工具执行 `node scripts/next-upstream-sync.mjs prepare --head $parent --target $target --out <尚不存在的目录>` 生成新材料。报告为官方历史分叉、缺少候选时，保留旧游标并确认官方历史。镜像故障从 mirror/SSH 作业接手，核对镜像引用、工作流触发条件和专用 deploy key。
3. 从干净的社区父提交取得同步脚本的绝对路径。在完整克隆中执行 `node <脚本> resolve --report <报告绝对路径> --bundle <bundle绝对路径> --worktree <新工作目录>`。进入恢复工作树。`git ls-files -u` 给出索引阶段，`git show :1:<路径>`、`:2:<路径>`、`:3:<路径>` 分别对应上次官方基线、当前社区版、本批官方版；增删或改名可能只有部分阶段。结合 `git diff $base $target -- <路径>` 和社区实现、调用者、测试逐项判断。
4. 沿用官方新接口和目录迁移，把仍需保留的社区行为接到新实现。遇到等价实现先跑原社区回归。重点检查 Next 桌面身份及安装更新、插件解析和归档预检、工作区与会话功能、已发布的持久化格式。按组件重生目录、配对记录和锁文件，保留社区 workspace importer 并对齐社区包版本。官方工作流放在 `.github/upstream-workflows/*.disabled`，社区活动工作流和本维护规则按社区职责逐项审查。按文件处理冲突，整批取一侧会丢失另一侧的有效改动。
5. 可由源码和测试确定的语义冲突由执行代理直接修复。遇到确实互斥的产品选择、不可逆数据变更、上游历史改写或无法获得的权限时，保留候选和恢复路径，把具体分歧、影响和需要的决定交给维护者。等待决定的同一问题，在输入或条件变化后续办。

## 验证、快进和发布

1. 逐项暂存本批改动，核对 `git ls-files -u` 为空、`git diff --cached --check` 通过。仍在恢复工作树、HEAD 仍为报告父提交时，用同一可信脚本执行 `node <脚本> finish --report <报告绝对路径>`，保存返回的 `candidate`。此命令生成 Git 对象。另建 worktree 检出该 SHA，核对 `git show -s --format=%P HEAD` **只有**报告中的父提交，`git show HEAD:.github/next-upstream-base` 等于目标 SHA。后续修复也保持单父历史。
2. 使用候选声明的 Node 和 pnpm，执行 `pnpm install --frozen-lockfile`。按[推送前检查](../dsh-pre-push-checks/SKILL.md)运行冲突涉及的测试和生成物检查。版本升级执行 `pnpm run release:verify --family dsh`，整仓源码升级依次执行 `pnpm run build:artifacts --serial` 和 `pnpm run build:check --serial`。涉及包结构、文档或存储历史时执行对应的 `hygiene`、`doc-sync` 及迁移回归。为 Next 特有功能保留实际行为断言。
3. 在干净候选上把 `HEAD` 普通推送到本次的临时 `codex/` 验证分支。从该分支运行 `gh workflow run next-sync-validation.yml -R $repo --ref <验证分支>`，跟踪返回的 run ID。在 `gh run view <run-id> -R $repo --json headSha,conclusion,jobs` 核实 headSha 为确切候选，`linux`、`windows-installer` **均成功**。自动合入的可复用工作流从制品检出候选，以其固定的 `candidate_sha` 核对。修复后对新 SHA 重新验证。[双平台验证](../../../.github/workflows/next-sync-validation.yml)
4. 手动恢复的候选验证通过后，再读 `git ls-remote origin refs/heads/main`。仍为报告父提交，且出站范围是其线性后继时，执行 `git push origin HEAD:refs/heads/main` 并回读。直接快进即可交付。父提交变动则保存已解结果，在新父提交上重做三方集成并重验。保持 `main` 禁删、禁强推、线性历史规则。
5. 从确切社区提交查找 `gh run list -R $repo --workflow next-release.yml --commit <社区SHA>`，跟踪对应的[发布工作流](../../../.github/workflows/next-release.yml)直至完成。人工推送由 push 自动发包，工作流推送使用现有 dispatch 回执。失败先读失败步骤、草稿和当前 `main`。确需补发且当前主线仍是该 SHA 时，用 `gh workflow run next-release.yml -R $repo --ref main -f source_sha=<社区SHA>`；已被取代的提交跟进新主线的发布。
6. 核实公开标签指向该社区 SHA、Release 已退出草稿，Windows x64 EXE、`SHA256SUMS`、本渠道清单和 `latest.yml` 齐全。检查公开下载验收步骤实际成功，以及字节数、SHA-256、SHA-512 和清单目标相符。alpha 还要核对旧 RC 兼容标签的 `rc.yml` 指向同一安装器。使用安装器生命周期、断点续传和安装失败重试的真实运行结果。[打包与发布说明](../../../apps/desktop/packaging/README.zh.md)
7. 核证旧阻塞记录的官方目标都已被新游标包含，关闭对应的机器人 Issue。删除自己创建、已合入且没有独有工作或活动 PR 的临时分支。保留长期 `main` 和 `upstream-main` 以及其他会话仍在使用的分支。交付时给出官方范围、社区 SHA、验证与 Release 链接、实际变更和需要关注的兼容性事项。
