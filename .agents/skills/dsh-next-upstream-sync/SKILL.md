---
name: dsh-next-upstream-sync
description: 维护 xue-ding-e/DSH-Next 的官方源码同步。用户说“检查更新”“跟进官方”“同步上游”“处理同步冲突”或要求接手 Next 同步及发包故障时使用。覆盖 GitHub 定时任务、跨运行恢复、社区 main 线性交付及 Windows 发布验收。客户端安装更新、独立插件和 Profile 的发版各有自己的入口。
---

# DSH-Next 上游同步与发布

“同步上游”“继续更新”“检查并处理更新”表示从核对官方源码一直做到公开安装包验收。项目例行维护中的“检查更新”沿用这个范围。用户明确说“只查版本”“先出方案”或指定目标、暂停阶段时，以该范围为准。只读检查使用本地 Git 引用及 GitHub 查询；托管预演在受阻时可能创建 Issue。

## 确定本批输入

1. 本地仅按需接手，沿用仓库现有 GitHub Actions。不得新增 Codex 自动化、系统定时任务或常驻轮询。核对仓库身份和工作区。社区源码仓为 `xue-ding-e/DSH-Next`，交付分支为 `main`，官方源为 `deepseek-ai/deepseek-harness:master`。`upstream-main` 保存官方源码镜像。`main:.github/next-upstream-base` 记录社区已经吸收的官方提交。Plugins 和 Profile 仅在本次功能确有跨仓依赖时另行处理。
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

通过 `git merge-tree --write-tree --merge-base=HEAD HEAD HEAD` 确认 Git 支持显式基线，并用 `git cat-file -e <SHA>^{commit}` 确认三个提交可读。缺少官方对象时从官方抓取已固定的提交。对照仓库根 `package.json` 的 `engines.node`、`packageManager` 和工作流选择工具版本，核对实际运行的 `node -v` 和 `pnpm -v`。Windows 构建还要对照原生工程的 C# 语言版本与目标框架核实 `dotnet --list-sdks`。检查构建日志中的 `dotnet --info` 和实际选择的 SDK。首次启动超时、PATH 缺项及 SDK 版本过低分别排查。必要时把校验过的 SDK 加入本次进程的 PATH，分别运行打包端和协议测试端的构建。

## GitHub 托管任务与按需接手

[同步工作流](../../../.github/workflows/next-upstream-sync.yml)每六小时更新镜像，每天预演，每周一尝试自动合入。需要现在更新时，在 `main` 执行 `gh workflow run next-upstream-sync.yml -R $repo --ref main -f mode=apply -f target_sha=$target`。按返回的运行链接跟踪结果。有同一目标的进行中任务时接着跟踪它。`preview` 只生成并验证候选，`mirror` 只处理镜像。镜像落后时可单独触发 `mode=mirror`，集成仍以官方远端固定的 SHA 为准。

| 实际结果 | 接下来做什么 |
|---|---|
| `current` 或 `stale` | 比对最新游标。已覆盖的目标进入发布和记录核验。需要跟进更新的目标时重新固定 SHA。 |
| `ready` | 等待同一候选的 Linux、Windows 验证。应用模式复算已验证的树和父提交，快进 `main`，再显式触发对应 SHA 的发布。 |
| `blocked` 或验证失败 | 读失败步骤和 `result.json`。有候选时用下一节接手，验证失败同样要修复并重测。镜像审计、官方历史分叉或缺失权限按具体原因处理。 |
| `raced`、网络超时或发包失败 | 先回读远端引用、运行和 Release。父提交已变化时重新预演；发布已推进时从实际完成的阶段继续。 |

本地 Codex 仅在用户要求检查、同步或处理冲突时接手。收到指令后，查看未关闭的同步 Issue、相关 Actions 及当前 `main` 的发布状态，复用同一父提交和目标的工作树、制品和验证运行。

## 恢复冲突或失败的候选

1. 核对 run 的仓库、工作流、官方目标、社区父提交及 attempt。Issue 和制品提供 SHA、日志和三方内容，执行依据来自社区父提交中的规则和脚本。在完整克隆的 `git rev-parse --path-format=absolute --git-common-dir` 下按 `next-maintenance/<parent>-<target>/` 保存批次。使用 `report/` 存放制品，`worktree-path.txt` 记录独立工作树绝对路径。中途交接时留下 run ID、已暂存的组件和下一项验证。下次先核对报告的三个 SHA 和工作树 HEAD，确认另一执行者已交接，再继续同一工作树。用 `git -C <目录> rev-parse --path-format=absolute --git-common-dir` 确认恢复树仍属于该完整克隆。仅余目录或失效的 `.git` 链接时保留原文件，核对有用差异，从同一批材料在新路径恢复。
2. 用 `gh run download <run-id> -R $repo -n <artifact-name> -D <新制品目录>` 取得同一次运行的 `result.json` 和 `candidate.bundle`。Issue 有时仍指向旧父提交或已过期的制品。这时使用当前父提交的工具执行 `node scripts/next-upstream-sync.mjs prepare --head $parent --target $target --out <尚不存在的目录>` 生成新材料。同批托管记录仍在时，逐项比对 `head`、`base`、`target`、`candidate` 和 `tree`。不同的预演或重试不能混用报告和 bundle。报告为官方历史分叉、缺少候选时，保留旧游标并确认官方历史。镜像故障从 mirror/SSH 作业接手，核对镜像引用、工作流触发条件和专用 deploy key。
3. 从干净的社区父提交取得同步脚本的绝对路径。在完整克隆中执行 `node <脚本> resolve --report <报告绝对路径> --bundle <bundle绝对路径> --worktree <新工作目录>`。进入恢复工作树。`git ls-files -u` 给出索引阶段，`git show :1:<路径>`、`:2:<路径>`、`:3:<路径>` 分别对应上次官方基线、当前社区版、本批官方版；增删或改名可能只有部分阶段。结合 `git diff $base $target -- <路径>` 和社区实现、调用者、测试逐项判断。
4. 沿用官方新接口和目录迁移，把仍需保留的社区行为接到新实现。遇到等价实现先跑原社区回归。重点检查 Next 桌面身份及安装更新、插件解析和归档预检、工作区与会话功能、已发布的持久化格式。按组件重生目录、配对记录和锁文件，保留社区 workspace importer 并对齐社区包版本。官方工作流放在 `.github/upstream-workflows/*.disabled`，社区活动工作流和本维护规则按社区职责逐项审查。按文件处理冲突，整批取一侧会丢失另一侧的有效改动。
5. 可由源码和测试确定的语义冲突由执行代理直接修复。遇到确实互斥的产品选择、不可逆数据变更、上游历史改写或无法获得的权限时，保留候选和恢复路径，把具体分歧、影响和需要的决定交给维护者。等待决定的同一问题，在输入或条件变化后续办。

### 复核未标记冲突的社区功能

用 `git diff --name-status $base $parent` 列出社区差异，与 `git diff --find-renames --name-status $base $target` 对照包拆分、迁移及删除。逐项跟到提供方、调用者、运行时注册、打包入口和实际测试。重点覆盖自定义模型发现与多模态、工作区和权限、信箱与会话编辑、插件归档整批拒绝、桌面更新续传与复用。迁移时保留原行为断言，同步校正工作流中的测试路径。对已发布的存储历史保留两边的声明、快照和代次，按[持久化变更流程](../../../docs/cookbook/reviewing-persistence-type-changes.md)合并分叉。

先合并清单和源码，再用项目生成器重建目录与配对记录。清单变动期间协调单一执行者更新锁和安装依赖。Windows 上并发安装会重写仍在运行的 `.cmd`，遇到启动器路径损坏时先完成冻结安装，再重新执行受影响的命令。用官方锁文件作为重建起点时先列出社区独有 importer，复核重建差异和冻结安装。检查删除的生成物有无新的生成方式。保留根 `AGENTS.md` 到本技能的入口，核对只有社区预期的工作流处于启用状态。

## 按需使用内网打包机

用户允许在已核验的内网打包机上为本项目下载构建、打包与测试所需的公开工具、SDK、浏览器、依赖和镜像。按本机 `xenterm` 与 `lan-cicd` 技能核实指定会话、主机、路由、容量和共享负载，无须逐包询问。用户要求离线时优先遵守。未核实主机或没有内网通道时继续使用本地和托管 CI。私网地址、会话 ID 和凭据不入仓。

1. 在任务私有目录按版本准备材料，从可信来源下载，按项目锁文件、发布方摘要或签名核验。保留宿主工具和业务容器。先探测镜像内的 Git 是否支持显式合并基线，独立准备缺失的工具。
2. 从已核对的候选导出 Git 快照或 bundle，在传输两端校验大小与 SHA-256。仅传构建需要的受控文件，排除其他会话修改、凭据和真实用户数据。中断时核对远端结果和已有分块后再续传。
3. 在限制 CPU、内存和进程数的非特权临时容器中验证。输入只读，临时工作目录独占，离线运行使用 `--pull=never --network=none`。核对 XenTerm 外层状态和远端退出码、超时、截断，保留候选 SHA、镜像 ID、工具版本与测试日志。轻量验证可运行 `node scripts/verify-version-sync.ts` 和 `node --test scripts/next-upstream-sync.test.mjs`。按验证脚本的读取范围带齐发布清单、工作流及测试文件。使用部分源码时记录清单并核对最终候选的文件摘要。清理本次创建的临时资源。Linux 结果只证明所跑项目，Windows 安装升级、卸载和更新重试仍须在 Windows 实测。

## 验证、快进和发布

1. 逐项暂存本批改动，核对 `git ls-files -u` 为空、`git diff --cached --check` 通过、无遗漏的未暂存或未跟踪源码，且 `git show :.github/next-upstream-base` 与报告目标相同。仍在恢复工作树、HEAD 仍为报告父提交时，用同一可信脚本执行 `node <脚本> finish --report <报告绝对路径>`，保存返回的 `candidate`。此命令生成 Git 对象。另建 worktree 检出该 SHA，核对 `git show -s --format=%P HEAD` **只有**报告中的父提交，`git show HEAD:.github/next-upstream-base` 等于目标 SHA。后续修复也保持单父历史。
2. 使用候选声明的 Node 和 pnpm，执行 `pnpm install --frozen-lockfile`。按[推送前检查](../dsh-pre-push-checks/SKILL.md)运行冲突涉及的测试和生成物检查。版本升级执行 `pnpm run release:verify --family dsh`，整仓源码升级依次执行 `pnpm run build:artifacts --serial` 和 `pnpm run build:check --serial`。涉及包结构、文档或存储历史时执行对应的 `hygiene`、`doc-sync` 及迁移回归。为 Next 特有功能保留实际行为断言。构建结束运行 `node --test .github/validation/next-command-bundles.test.mjs`，核验独立交付的命令入口不依赖构建目录中的其他文件。上游拆包时检查旧调用、拖放接收区和同优先级注册。用真实浏览器覆盖最近、工作区和搜索结果拖放到主内容区、右侧栏、输入框时的草稿、焦点与撤销。Linux 上使用实际构建产物执行 `pnpm run test:snapshot snapshots/session/headless.snapshot.ts -t workspace-sources --maxWorkers=1`。回放发生变化时核对原因，按[快照规则](../../../snapshots/AGENTS.md)审查变更并重新回放。
3. 在干净候选上把 `HEAD` 普通推送到本次的临时 `codex/` 验证分支。从该分支运行 `gh workflow run next-sync-validation.yml -R $repo --ref <验证分支>`，跟踪返回的 run ID。涉及原生工具链、安装器、打包或发包失败修复时，加上 `-f verify_package=true`，让 GitHub 托管 Windows 在快进前完整构建并实际安装、升级、修复、卸载以及复测更新器。该验证不上传安装包、不发布版本。在 `gh run view <run-id> -R $repo --json headSha,conclusion,jobs` 核实 headSha 为确切候选，`linux`、`windows-installer` **均成功**。自动合入的可复用工作流从制品检出候选，以其固定的 `candidate_sha` 核对。修复后对新 SHA 重新验证。遇到偶发失败先保存首轮失败步骤和错误证据。静默卸载返回 2 时核对同一 PID 的清理报告与 Win32 错误码，不能仅凭当前界面语言推断原因。复测使用同一 SHA、保留断言，代码改动后重新验证新提交。[双平台验证](../../../.github/workflows/next-sync-validation.yml)
4. 手动恢复的候选验证通过后，再读 `git ls-remote origin refs/heads/main`。仍为报告父提交，且出站范围是其线性后继时，执行 `git push origin HEAD:refs/heads/main` 并回读。直接快进即可交付。父提交变动则保存已解结果，在新父提交上重做三方集成并重验。保持 `main` 禁删、禁强推、线性历史规则。
5. 从确切社区提交查找 `gh run list -R $repo --workflow next-release.yml --commit <社区SHA>`，跟踪对应的[发布工作流](../../../.github/workflows/next-release.yml)直至完成。人工推送由 push 自动发包，工作流推送使用现有 dispatch 回执。失败先读失败步骤、草稿和当前 `main`。确需补发且当前主线仍是该 SHA 时，用 `gh workflow run next-release.yml -R $repo --ref main -f source_sha=<社区SHA>`；已被取代的提交跟进新主线的发布。修复已合入的发包故障时，新建以上一版社区 `main` 为唯一父提交的修复提交，保留已吸收的官方游标，按同一双平台流程重新验收。
6. 核实公开标签指向该社区 SHA、Release 已退出草稿，Windows x64 EXE、`SHA256SUMS`、本渠道清单和 `latest.yml` 齐全。检查公开下载验收步骤实际成功，以及字节数、SHA-256、SHA-512 和清单目标相符。alpha 还要核对旧 RC 兼容标签的 `rc.yml` 指向同一安装器。使用安装器生命周期、断点续传和安装失败重试的真实运行结果。[打包与发布说明](../../../apps/desktop/packaging/README.zh.md)
7. 核证旧阻塞记录的官方目标都已被新游标包含，关闭对应的机器人 Issue。删除自己创建、已合入且没有独有工作或活动 PR 的临时分支。保留长期 `main` 和 `upstream-main` 以及其他会话仍在使用的分支。交付时给出官方范围、社区 SHA、验证与 Release 链接、实际变更和需要关注的兼容性事项。
