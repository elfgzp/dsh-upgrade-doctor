# DSH Upgrade Doctor

DeepSeek Harness 桌面版提示有更新时，提前检查已安装的插件，把可修复的官方包下载到独立目录。旧版继续使用原来的插件。升级完成并退出 DSH 后，运行一次 `apply` 即可验证并切换，保留回滚副本。

例如从 `0.4.0-rc.1` 升到 `0.4.0-rc.2` 时，精确依赖旧内核的 `dsh-wecom` 和 `dsh-subagent-codex` 可能在启动时被跳过。即使 `--dump-config` 返回 0 也可能发生这种情况。Doctor 会检查启动器的警告和这两个 bundle 实际生成的配置行。

![桌面更新预检与 WeCom 插件预下载](https://raw.githubusercontent.com/elfgzp/dsh-upgrade-doctor/main/docs/upgrade-doctor.png)

## 在桌面版使用

1. 打开 **设置 → 插件 → 添加插件**，填入 `github:elfgzp/dsh-upgrade-doctor#v0.2.3`。待手头的任务结束后，完全退出并重新打开 DSH。
2. 打开 **设置 → 升级前检查**。桌面端报告有可用更新、开始下载或下载完毕时，Doctor 会按目标版本自动检查。也可以点 **重新检查**。
3. 看到“修复已准备”后，按平时的流程升级桌面版。若显示需要人工处理，先解决相关插件冲突再重新检查。
4. 升级完成后，**完全退出 DSH**，在终端运行设置页给出的命令，然后再打开 DSH。命令行会在隔离副本中调用新启动器复核，确认通过才替换正式文件。

桌面接口只提供通知，无法暂停原生更新。首次启动新版时可能暂时缺少插件。Doctor 不会替你升级、退出或重启 DSH，也不会自动写入兼容性豁免。

## 在 Web 版使用

从 v0.2.3 起，Web 所有者可以在 **设置 → 升级前检查** 点击 **检查当前版本**，查看运行版本、已声明的兼容性冲突和本版本的修复对话。此操作不会发起推理。输入高于现用版本的完整版本号，点击 **准备升级** 才会准备候选文件。服务端用 `--profile web` 配置 AI 策略。Web 页面不会替换运行时或重启服务。

升级后请同时查看服务启动日志，留意 `did not activate`。即使配置中可以看到插件，它仍可能在初始化时拒绝特定的宿主版本。对设置、会话、工具等关键功能应另做实际操作验证。使用 `file:` 和 `link:` 安装的本地覆盖需要单独维护。

新修复对话首轮先用中文解释方案，然后给出机器读取的补丁。追问按普通中文对话处理。对已运行验收测试的补丁，只有目标版本与当前宿主匹配，且安装文件与已验收的候选一致时，Doctor 才会在原修复对话中提供安装与验收记录。该记录不代表所有功能已经实测。

## 让 AI 修复第三方插件

在 **设置 → 升级前检查 → AI 修复** 点击 **打开修复对话**，即可查看该插件对应的本机 DSH 会话。经历两轮修复时，**打开首次修复对话** 和 **打开 Fork 修复对话** 分别跳转到对应轮次。打开已有记录不会重新发起推理。会话已归档、未同步到本机或读取失败时，页面保留会话 ID 和重试入口。没有生成会话 ID 的失败不会显示跳转按钮。

从 v0.2.2 起，每轮 AI 修复在 `$DSH_HOME/upgrade-doctor/<profile>/workspaces/` 下使用独立的空目录。DSH 继续对话时会检查原目录，保留需要追问的会话时请同时保留它的目录。启动用的临时权限配置在本轮结束后清理。按钮只打开原对话，后续发送的消息使用桌面端当前会话的权限和模型，不会自动改写已验证的候选。对于旧版本保留在本机修复计划中的会话，如果原目录符合 Doctor 的临时目录格式，宿主会在校验工作目录时尝试重建缺失的空目录。

从 v0.2.0 起，Doctor 能为公开插件启动独立的 DSH headless 会话。升级前先获取官方依赖，再检查版本声明及实际启动器报告的 `patch: entry ... not found`。AI 会话和远程操作需显式启用。下面的配置以默认 macOS Desktop 安装为例。

```bash
doctor="$HOME/.dsh/profiles/desktop/node_modules/dsh-upgrade-doctor/cli.js"

# 桌面通知触发 AI 修复，首次候选无法通过时，允许在自己的 GitHub 账号建 fork 再修
node "$doctor" configure --ai --fork --headless "$(command -v dsh)"

# 也可只运行一次，指定目标启动器以及由你提供的回归测试
node "$doctor" repair --target 0.4.0-rc.2 --name dsh-example \
  --reason "Describe the observed failure here" --test-file ./acceptance.test.mjs \
  --fork --runtime "/path/to/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"

# 禁用后续自动会话和 GitHub 操作
node "$doctor" configure --off
```

- 需要可以正常推理的 `dsh --profile headless`、Git 和已登录的 `gh`。推理 CLI 可以独立于目标启动器。沿用 headless 本身的模型和配额，可能产生模型费用。传 `--reason` 时请只写可以交给该模型的故障信息。
- 首轮仅向模型提供经筛选的公开源码、版本和故障摘要。优先读取 pnpm 锁定的 GitHub 提交。会话为只读，工具禁用后才发送输入。Doctor 只接受对既有文件的精确替换。用户 profile、凭据及完整日志均不作为提示输入。
- 首轮改动无法应用、验证不通过或与安装文件不一致时，开启 `--fork` 会创建或复用当前账号的同源 fork，在新分支中发起第二次会话。自己拥有的仓库直接开分支。拒绝同名异源仓库。推理服务不可用时会报告失败。每批最多处理 3 个符合条件的插件，每个最多两轮。已有可复用候选时传 `--force` 可要求重试。
- `--fork` 会在 GitHub 产生公开仓库，修改保留在本地修复分支。另加 `--publish` 才允许将通过验证的补丁推到个人仓库的新分支，绝不修改上游或默认分支。自动模式仅在第二轮允许发布，单次 `repair --publish` 也允许发布首轮结果。远程发布要求实际启动器与目标版本一致，涉及 JS/TS 逻辑时还需通过指定的 `--test-file`。命令行加 `--json` 查看候选所在目录、会话 ID、停止阶段和发布结果。
- 预演不会执行仓库安装脚本。使用 `--test-file` 时，只传入你信任的 Node 测试文件。测试复制到候选仓库根目录执行，可用 `import './lib/index.js'` 等相对路径。候选必须通过语法、版本声明和启动器配置检查。跨版本预检可能暂时使用当前启动器，`verify` 与 `apply` 始终要求目标版本。正式应用会重新校验原包与候选指纹，并把修复纳入备份和回滚。
- 自动修复仅覆盖根目录为目标包的公开 GitHub 仓库，要求提交的源文件与安装内容匹配。暂不自动打包编译产物或改写任意 monorepo。应用后的本地补丁可能被包管理器重装覆盖。需要长期固定时可使用已发布候选的 GitHub 提交安装来源。

## 直接用命令行

适用于 macOS 默认桌面安装。需要 Node.js、与 profile 匹配的 pnpm 及已安装的 DSH。优先使用 DSH 托管的 Node 和 pnpm。版本号仅作示例，请换成桌面端提示的完整版本。

```bash
# 未安装插件时，也可单独安装 CLI
npm install -g github:elfgzp/dsh-upgrade-doctor#v0.2.3
target=0.4.0-rc.2

# 升级前，先查看风险，再下载到隔离目录
dsh-upgrade-doctor check --target "$target"
dsh-upgrade-doctor prepare --target "$target"

# 可选，已解压新桌面版时，直接用其内置 CLI 预演
dsh-upgrade-doctor verify --target "$target" \
  --runtime "/path/to/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"

# 升级后且 DSH 已退出时执行
dsh-upgrade-doctor apply --target "$target"

# 如需恢复旧插件，同样在 DSH 退出后执行
dsh-upgrade-doctor rollback --target "$target"
```

只装了桌面插件时，可把上面的 `dsh-upgrade-doctor` 换成 `node "$HOME/.dsh/profiles/desktop/node_modules/dsh-upgrade-doctor/cli.js"`。自定义目录请设置 `DSH_HOME`，并使用实际的 CLI 路径。

- `--profile` 默认为 `desktop`。Web 版可以用 `--profile web --runtime /path/to/dsh`。macOS 的 `desktop apply` 始终核对已安装应用内置的 CLI。
- `check` 和 `prepare` 可用 `--current` 指定当前版本。另有 `--json` 便于脚本读取。退出码 0 表示本步骤成功，2 表示发现冲突或有待人工处理项，1 表示执行出错。
- 如果更新过程改动了 profile，旧计划将失效。可在当前版本重新运行 `prepare` 和 `apply`。回滚只恢复 Doctor 替换过的包和依赖记录，桌面应用本身保留当前版本。

## 支持范围

| 情况 | 处理 |
| --- | --- |
| 包声明了 `engines.dsh` | 优先按此范围检查，包含预发布版本 |
| 没有声明引擎范围 | 检查 `@deepseek-ai/dsh` 和 `@deepseek-ai/dsh-*` 的 peer 依赖，单列未声明范围的包 |
| 与目标不兼容，来源为精确锁定版本的官方包 | 仅预取下列七个包中需要升级的项，并回读名称、版本与要求 |
| 可定位到公开 GitHub 仓库的第三方包 | 启用 AI 后，在隔离副本中尝试源码修复 |
| 私有包、文件依赖、本地链接、无法验证来源的包 | 只报告风险，保留原包 |
| 目标版本尚未发布、依赖树发生额外变化、配置有改动 | 停止应用，保留原环境 |

官方包预取支持 `@deepseek-ai/` 下的 `dsh-attachment`、`dsh-session-auto-resume`、`dsh-subagent-acp`、`dsh-subagent-codex`、`dsh-user-questions`、`dsh-webhook`、`dsh-wecom`。同版本的官方传递依赖需要与预取文件一致。暂不处理全新依赖树和任意安装布局。未声明版本范围、宿主自带的 bundle 和精确豁免会分别列在 JSON 中。预演只验证配置组合与版本声明，不能证明所有插件功能都可用。

## 本地数据与恢复

- 官方包预取只把允许的包交给 pnpm，关闭安装脚本。缓存位于 `$DSH_HOME/upgrade-doctor/<profile>/<target>/`，默认根目录为 `~/.dsh`。同一计划可复用。缓存包含传递依赖，可能占用数百 MB。
- `verify` 与 `apply` 会在临时目录复制本地 profile 的依赖、相关配置与项目级 npm 设置。pnpm 会沿用正常的依赖源和缓存策略，可能联网。确认这些来源可信再运行。临时副本在结束时清理。没有遥测，也不上传配置或诊断报告。
- 请在没有其他安装、同步或编辑任务运行时执行 `apply` 和 `rollback`。使用 pnpm hoisted 布局，尽量与创建 profile 的版本完全一致。若发现无关变更、元数据差异或备份冲突，Doctor 会拒绝替换。
- 发生中断时，先确认上次进程已退出，再运行 `rollback`。如果应用后又手改了目标文件，回滚会拒绝覆盖。请保留对应目标目录下的 `backup` 和 `journal.json`，核对差异后再处理。

## 开发验证

```bash
npm ci --ignore-scripts
npm test
```

已在 macOS 上用 `0.4.0-rc.1` 和 `0.4.0-rc.2` 的真实启动器、独立 Web 实例及浏览器检查设置页。测试使用模拟桌面更新事件，实际下载并核对官方包。已在独立 profile 演练应用和回滚。未经验证的范围包括原生更新器全程、Windows 和 Linux 桌面端。
