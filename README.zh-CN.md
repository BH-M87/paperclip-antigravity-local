# Antigravity Local for Paperclip

[English](./README.md) | 简体中文

让 [Paperclip](https://github.com/paperclipai/paperclip) 员工通过本机的 Google Antigravity CLI（`agy`）运行任务，复用已登录的账号。适配器会发现可用模型、按任务恢复会话，并将执行进度、最终答复和 Token 用量回传给 Paperclip。

**适配器类型**：`antigravity_local`。这是面向自托管 Paperclip 的独立适配器，仅在本机运行，可与内置适配器共存。非 Google 或 Paperclip 官方项目。

## 安装

已在 macOS、Paperclip `2026.1207.0`、Node.js `24.24.0` 和 Antigravity CLI `1.5.30` 上验证。依赖要求：Node.js `>=24.11`、`@paperclipai/adapter-utils` `2026.1207.0`。

### 1. 检查 CLI 登录状态

使用运行 Paperclip 的同一系统账号安装 Antigravity CLI，确保 Paperclip 服务能通过 `PATH` 找到 `agy`。如需登录，先在该账号的终端中执行 `agy login`，再确认列表中有你要使用的模型：

```sh
agy --version
agy models
```

### 2. 链接 Paperclip 的适配器工具包

将仓库克隆到长期保留的目录。把 `PAPERCLIP_ROOT` 设为 Paperclip 安装目录，也就是包含其 `node_modules` 的目录，而不是本适配器的仓库目录。以下命令会链接宿主已安装的工具包，确保双方使用同一版本。

```sh
git clone https://github.com/BH-M87/paperclip-antigravity-local.git
cd paperclip-antigravity-local

PAPERCLIP_ROOT="/absolute/path/to/paperclip"
ADAPTER_UTILS="$PAPERCLIP_ROOT/node_modules/@paperclipai/adapter-utils"
test -f "$ADAPTER_UTILS/package.json" &&
  npm install --offline --ignore-scripts --no-save --package-lock=false \
    --no-fund --no-audit "$ADAPTER_UTILS" &&
  npm test
```

测试使用 `tests/bin/agy` 模拟 CLI，不会调用真实模型。请勿将该目录加入日常使用的 `PATH`。

### 3. 注册适配器

使用 Paperclip 实例管理员账号，在适配器管理中选择从本地路径安装，指向本仓库根目录。也可以向 `POST /api/adapters/install` 发送以下 JSON，将示例路径替换为本仓库的绝对路径：

```json
{
  "packageName": "/absolute/path/to/paperclip-antigravity-local",
  "isLocalPath": true
}
```

安装后请保留仓库目录和依赖链接。适配器代码在 Paperclip 服务进程内运行，升级前请先审核变更。

## 员工配置

创建或编辑员工时，选择 `antigravity_local`，再选择当前账号支持的模型族和思考档位。例如：

```json
{
  "model": "gemini-4-carbon",
  "modelReasoningEffort": "high",
  "timeoutSec": 600,
  "graceSec": 10
}
```

该示例对应 `gemini-4-carbon-high`。不支持的组合会明确报错，不会悄悄切换模型。选择 **Auto** 时，适配器优先使用无档位后缀的型号，其次是 High，最后使用该模型族在列表中的第一项。

## 分配技能

在 Paperclip 的员工 **Skills** 页选择技能。从 `0.3.0` 起，普通 CLI 和 ACP 两种模式都支持按次挂载。宿主机 `~/.agents/skills` 下的外部技能仅供查看，由用户自行管理。对于 Paperclip 默认补入的 `paperclip`、`complain` 和 `suggestion-box`，适配器只保留显式分配的技能。

每轮运行时，适配器把已分配的技能复制到独立的私有临时目录，通过 `--add-dir` 传给 `agy`。提示中会列出本轮的 `SKILL.md` 路径，并直接附上连接器技能说明。项目目录和用户主目录都不会写入技能文件。成功、失败或取消后都会清理临时目录。

每个技能必须包含普通文件 `SKILL.md`，最多 200 个文件、合计不超过 16 MiB。源目录可以是软链接，适配器会将实际目录内的软链接复制为实文件，跳过坏链、循环、指向技能目录外的链接及 `.git`、`node_modules`、`.DS_Store`、`__pycache__`。

从 `0.2.1` 升级后，每个已有任务在下一轮都会新建会话。之后仅临时目录路径变化时，可以复用会话。增删技能、升级版本、修改挂载文件或更改连接器技能说明都会新建会话。

## 使用 Paperclip 分配的工具（可选）

`assignedMcp` 默认关闭。先在 Paperclip 给指定员工分配连接，配置每个工具的访问与审批规则，再为该员工开启 **Use assigned Paperclip tools**。建议先做一次只读查询，在运行记录中核对工具调用和权限决定。

开启后，每轮单独启动沙箱中的 `agy acp`。本机临时转接服务将带命名空间的工具映射为 CLI 能识别的名称。Paperclip 当轮凭据只在转接服务内存中使用，CLI 使用另一个临时凭据。只有会话、服务器、工具名和参数均匹配的单次 ACP 请求才能转交 Paperclip。最终是否放行、拒绝或等待人工审批，由 Paperclip 决定。适配器不会替用户批准待审操作。

每轮串行处理最多 32 个不同请求，拒绝相同工具和参数的重复调用、名称冲突、未支持的工具及其他本地授权请求。分配发生变化时新建会话。任务状态修复期间禁止重放工具。结果不明时先检查原任务及工具调用记录。

对于新分派并已签出的 Ask 问答，工具成功返回且模型明确报告完成后，适配器会复核公司、员工、当前运行与任务归属，再把答复写回原任务并标记完成。

由用户创建并新分派的 Standard 任务若全程只使用 ego-lite，模型可在末行用 `[[BROWSER_REVIEW]]` 提交人工审核。工具必须全部成功且有打开页面和关闭空间的回执，任务归属必须保持一致。阻塞、人工接管、结果格式约束或既有执行策略都会阻止自动提交。满足条件时任务转为 `in_review`，由创建任务的用户复核。其他任务模式沿用原有流程。

## 工作区与会话

- **新任务优先使用项目工作区（Project Workspace）。** 在 Paperclip 项目中设置本地文件夹，再将任务关联到该项目。无项目时，Paperclip 可以分配任务目录或员工目录。新员工的 `Working directory (deprecated)` 建议留空。
- 旧版 `adapterConfig.cwd` 仅作兼容：当 Paperclip 未提供目录或工作区来源为 `agent_home` 时，可使用此配置。项目目录和显式指定的任务目录优先。不能将文件系统根目录或用户主目录作为工作区。
- 只有公司、员工、任务、工作区、仓库引用、目录、执行环境和模型都匹配时，适配器才使用明确的会话 ID 恢复上下文。不会自动接续全局最近的会话，也不支持导入内置 Antigravity Runner 的旧会话。
- 岗位指令、任务描述、唤醒上下文和可用的交接信息通过标准输入传给 `agy`。Paperclip 接收执行进度、最终答复和单轮 Token 用量。恢复会话时，适配器按累计用量的差值计算本轮用量，不估算订阅费用。

## 权限与限制

- 适配器复用 CLI 登录，不读取或复制 Google 登录文件，不接受 Google API Key 覆盖或托管 AI 连接。同一系统账号下的多个员工可能共享登录和配额。工作目录和会话分开，不代表系统权限也已隔离。
- 默认 CLI 模式保留 `--sandbox`，需要交互审批的操作可能失败。可选的 ACP 模式仅按上面的规则转交已分配的工具请求。
- 仅支持本机执行，不支持 SSH、远程执行环境、ACP 常驻会话或 Google Drive 授权。本地执行仍会将任务上下文发送给所选模型，分派任务前请先检查敏感资料。
- 与 [gemini-local](https://github.com/paperclipai/paperclip/tree/v2026.1207.0/packages/adapters/gemini-local) 共用 Paperclip 的提示构造、工作区环境、进程控制和会话轮换工具。模型发现、会话参数和流式输出解析针对 `agy` 单独实现。

## 验证与维护

Paperclip 的环境检查会验证 CLI、模型列表和已配置的工作目录，不会向模型发送提示。要验证真实会话，可在测试任务中给员工一个随机短语，在同一任务的下一轮要求复述，再核对会话 ID、执行日志和 Token 用量。

| 接口 | 用途 |
| --- | --- |
| `/api/adapters/antigravity_local/config-schema` | 员工配置字段 |
| `/api/adapters/antigravity_local/ui-parser.js` | 界面使用的运行日志解析器 |

升级 Paperclip 后，请核对工具包版本并重新运行测试。热重载会刷新入口、界面日志解析器、运行循环、事件流、提示与会话逻辑、技能和工具转接模块。如果修改了其他依赖模块，请在没有任务运行时重启 Paperclip。
