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

## 工作区与会话

- **新任务优先使用项目工作区（Project Workspace）。** 在 Paperclip 项目中设置本地文件夹，再将任务关联到该项目。无项目时，Paperclip 可以分配任务目录或员工目录。新员工的 `Working directory (deprecated)` 建议留空。
- 旧版 `adapterConfig.cwd` 仅作兼容：当 Paperclip 未提供目录或工作区来源为 `agent_home` 时，可使用此配置。项目目录和显式指定的任务目录优先。不能将文件系统根目录或用户主目录作为工作区。
- 只有公司、员工、任务、工作区、仓库引用、目录、执行环境和模型都匹配时，适配器才使用明确的会话 ID 恢复上下文。不会自动接续全局最近的会话，也不支持导入内置 Antigravity Runner 的旧会话。
- 岗位指令、任务描述、唤醒上下文和可用的交接信息通过标准输入传给 `agy`。Paperclip 接收执行进度、最终答复和单轮 Token 用量。恢复会话时，适配器按累计用量的差值计算本轮用量，不估算订阅费用。

## 权限与限制

- 适配器复用 CLI 登录，不读取或复制 Google 登录文件，不接受 Google API Key 覆盖或托管 AI 连接。同一系统账号下的多个员工可能共享登录和配额。工作目录和会话分开，不代表系统权限也已隔离。
- CLI 保留 `--sandbox`，不自动批准工具请求。需要交互审批的操作可能失败。任务中断后，请先核实已执行的操作，再决定是否重试。
- 仅支持本机执行，不支持 SSH、远程执行环境、ACP 常驻会话或 Google Drive 授权。本地执行仍会将任务上下文发送给所选模型，分派任务前请先检查敏感资料。
- 与 [gemini-local](https://github.com/paperclipai/paperclip/tree/v2026.1207.0/packages/adapters/gemini-local) 共用 Paperclip 的提示构造、工作区环境、进程控制和会话轮换工具。模型发现、会话参数和流式输出解析针对 `agy` 单独实现。

## 验证与维护

Paperclip 的环境检查会验证 CLI、模型列表和已配置的工作目录，不会向模型发送提示。要验证真实会话，可在测试任务中给员工一个随机短语，在同一任务的下一轮要求复述，再核对会话 ID、执行日志和 Token 用量。

| 接口 | 用途 |
| --- | --- |
| `/api/adapters/antigravity_local/config-schema` | 员工配置字段 |
| `/api/adapters/antigravity_local/ui-parser.js` | 界面使用的运行日志解析器 |

切换已有员工前，请备份原配置及岗位指令，不要将备份提交到 Git。升级 Paperclip 后，请核对工具包版本并重新运行测试。热重载只刷新入口和界面日志解析器。如果修改了依赖模块，请在没有任务运行时重启 Paperclip。
