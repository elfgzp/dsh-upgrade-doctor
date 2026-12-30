# DSH Upgrade Doctor

DeepSeek Harness 桌面版提示有更新时，提前检查已安装的插件，把可修复的官方包下载到独立目录。旧版继续使用原来的插件。升级完成并退出 DSH 后，运行一次 `apply` 即可验证并切换，保留回滚副本。

例如从 `0.4.0-rc.1` 升到 `0.4.0-rc.2` 时，精确依赖旧内核的 `dsh-wecom` 和 `dsh-subagent-codex` 可能在启动时被跳过。即使 `--dump-config` 返回 0 也可能发生这种情况。Doctor 会检查启动器的警告和这两个 bundle 实际生成的配置行。

![桌面更新预检与 WeCom 插件预下载](https://raw.githubusercontent.com/elfgzp/dsh-upgrade-doctor/main/docs/upgrade-doctor.png)

## 在桌面版使用

1. 打开 **设置 → 插件 → 添加插件**，填入 `github:elfgzp/dsh-upgrade-doctor#v0.1.0`。待手头的任务结束后，完全退出并重新打开 DSH。
2. 打开 **设置 → 升级前检查**。桌面端报告有可用更新、开始下载或下载完毕时，Doctor 会按目标版本自动检查。也可以点 **重新检查**。
3. 看到“修复已准备”后，按平时的流程升级桌面版。若显示需要人工处理，先解决相关插件冲突再重新检查。
4. 升级完成后，**完全退出 DSH**，在终端运行设置页给出的命令，然后再打开 DSH。命令行会在隔离副本中调用新启动器复核，确认通过才替换正式文件。

桌面接口只提供通知，无法暂停原生更新。首次启动新版时可能暂时缺少插件。Doctor 不会替你升级、退出或重启 DSH，也不会自动写入兼容性豁免。

## 直接用命令行

适用于 macOS 默认桌面安装。需要 Node.js、与 profile 匹配的 pnpm 及已安装的 DSH。优先使用 DSH 托管的 Node 和 pnpm。版本号仅作示例，请换成桌面端提示的完整版本。

```bash
# 未安装插件时，也可单独安装 CLI
npm install -g github:elfgzp/dsh-upgrade-doctor#v0.1.0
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

## 首版范围

| 情况 | 处理 |
| --- | --- |
| 包声明了 `engines.dsh` | 优先按此范围检查，包含预发布版本 |
| 没有声明引擎范围 | 检查 `@deepseek-ai/dsh` 和 `@deepseek-ai/dsh-*` 的 peer 依赖，单列未声明范围的包 |
| 与目标不兼容，来源为精确锁定版本的官方包 | 仅预取下列六个包中需要升级的项，并回读名称、版本与要求 |
| Git、文件、本地链接、自定义版本范围、第三方包 | 报告声明冲突，不替换代码 |
| 目标版本尚未发布、依赖树发生额外变化、配置有改动 | 停止应用，保留原环境 |

首版支持 `@deepseek-ai/` 下的 `dsh-attachment`、`dsh-subagent-acp`、`dsh-subagent-codex`、`dsh-user-questions`、`dsh-webhook`、`dsh-wecom`。同版本的官方传递依赖需要与预取文件一致。暂不处理插件源代码 API 迁移、全新依赖树和任意安装布局。未声明版本范围、宿主自带的 bundle 和精确豁免会分别列在 JSON 中。预演只验证配置组合与版本声明，不能证明所有插件功能都可用。

## 本地数据与恢复

- 后台预取只把允许的官方包交给 pnpm，关闭安装脚本。缓存位于 `$DSH_HOME/upgrade-doctor/<profile>/<target>/`，默认根目录为 `~/.dsh`。同一计划可复用。缓存包含传递依赖，可能占用数百 MB。
- `verify` 与 `apply` 会在临时目录复制本地 profile 的依赖、相关配置与项目级 npm 设置。pnpm 会沿用正常的依赖源和缓存策略，可能联网。确认这些来源可信再运行。临时副本在结束时清理。没有遥测，也不上传配置或诊断报告。
- 请在没有其他安装、同步或编辑任务运行时执行 `apply` 和 `rollback`。使用 pnpm hoisted 布局，尽量与创建 profile 的版本完全一致。若发现无关变更、元数据差异或备份冲突，Doctor 会拒绝替换。
- 发生中断时，先确认上次进程已退出，再运行 `rollback`。如果应用后又手改了目标文件，回滚会拒绝覆盖。请保留对应目标目录下的 `backup` 和 `journal.json`，核对差异后再处理。

## 开发验证

```bash
npm ci --ignore-scripts
npm test
```

已在 macOS 上用 `0.4.0-rc.1` 和 `0.4.0-rc.2` 的真实启动器、独立 Web 实例及浏览器检查设置页。测试使用模拟桌面更新事件，实际下载并核对官方包。已在独立 profile 演练应用和回滚。未经验证的范围包括原生更新器全程、Windows 和 Linux 桌面端。
