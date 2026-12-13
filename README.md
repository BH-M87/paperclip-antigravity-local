# Antigravity Local for Paperclip

A local-only [Paperclip](https://github.com/paperclipai/paperclip) adapter for the signed-in Google Antigravity CLI (`agy`). It discovers models and thinking levels, carries task context across turns, and reports progress, responses and usage. It does not replace any built-in adapter.

**适配器类型**：`antigravity_local`。已在 macOS、Paperclip 2026.1207.0、Node 24.24.0 和 Antigravity CLI 1.5.30 上验证。面向自托管、本机运行的 Paperclip。非 Google 或 Paperclip 官方项目。

## 安装

1. 在运行 Paperclip 的系统用户下安装 Antigravity CLI，确认 `agy --version` 和 `agy models` 可用。首次使用可在终端执行 `agy login`。
2. 将仓库克隆到长期保留的目录，使用 Node 24.24.0。将下面的 `PAPERCLIP_ROOT` 设为已安装 Paperclip 的 npm 目录，确保其下已有匹配版本的 `@paperclipai/adapter-utils`。

```sh
git clone https://github.com/BH-M87/paperclip-antigravity-local.git
cd paperclip-antigravity-local
PAPERCLIP_ROOT="/absolute/path/to/paperclip"
test -f "$PAPERCLIP_ROOT/node_modules/@paperclipai/adapter-utils/package.json" &&
  npm install --offline --ignore-scripts --no-save --package-lock=false --no-fund --no-audit "$PAPERCLIP_ROOT/node_modules/@paperclipai/adapter-utils"
npm test
```

3. 用实例管理员权限，在 Paperclip 的适配器管理中选择从本地路径安装，指向本仓库根目录。等价接口为 `POST /api/adapters/install`，请求体为 `{"packageName":"/absolute/path/to/paperclip-antigravity-local","isLocalPath":true}`。安装后请保留目录和依赖链接。适配器在服务进程内运行，升级前请审核代码。
4. 创建或编辑员工，选择 `antigravity_local`，从 `agy models` 返回的可用型号中选模型族和思考档位。选择一个在当前账户可用的组合，例如：

```json
{
  "model": "gemini-4-carbon",
  "modelReasoningEffort": "high",
  "timeoutSec": 600,
  "graceSec": 10
}
```

该示例对应 `gemini-4-carbon-high`。不支持的模型或档位会明确报错。Auto 优先选择无档位后缀的型号，其次是 High，最后才使用该模型族的目录首项。

## 工作区与会话

- **新任务优先使用 Project Workspace。** 在 Paperclip 项目下选择已有的本地文件夹，再将任务关联到项目。无项目时可以使用 Paperclip 分配的任务目录或员工目录，无须在员工设置里填 `Working directory (deprecated)`。
- 旧版 `adapterConfig.cwd` 仅作兼容：当宿主没有提供目录，或来源为 `agent_home` 时，可使用此配置。项目或显式任务目录优先。禁止使用整个用户主目录或文件系统根目录。
- 在同一公司、员工、任务、工作区、目录、执行环境和模型下通过明确的会话 ID 恢复，不使用全局最近会话。切换范围时开启新会话。原生 Antigravity Runner 的旧会话不能直接导入。
- 输入通过 stdin 传递，包含岗位指令、任务描述、唤醒内容及可用的交接信息。执行进度、最终答复和单轮用量回传至 Paperclip。会话累计用量按差值统计，不把订阅额度换算为虚构费用。

## 权限与限制

- 沿用当前用户的 CLI 登录，不读取或拷贝 Google 登录文件，不接受 Google API Key 或托管 AI 连接覆盖。本机多个员工可能共享同一登录及配额。工作目录与会话隔离不等同于系统账号或权限隔离。
- 保留 CLI 的 `--sandbox`，不自动批准工具请求。需要用户交互的操作可能失败。中断后先核实已经发生的操作，再决定是否重试。
- 仅适用于本机，不支持 SSH、远程执行环境、ACP 常驻会话或 Google Drive 授权。模型的最终答复可能包含业务信息，使用前请确认任务资料允许发送到相应模型。
- 与 [gemini-local](https://github.com/paperclipai/paperclip/tree/v2026.1207.0/packages/adapters/gemini-local) 共享 Paperclip 的提示构造、工作区环境、进程控制和会话轮换工具；模型发现、会话参数和流式输出解析针对 `agy` 单独实现。

## 验证与维护

- `npm test` 使用 `tests/bin/agy` 模拟命令，不调用真实模型。不要把该测试目录加入日常 PATH。
- Paperclip 环境检查验证 CLI、模型目录和指定的工作目录，不发送模型提示。完整验证可以在测试任务中发送随机短语，在同一任务的下一轮要求复述，核对会话 ID、日志与用量。
- 配置接口：`/api/adapters/antigravity_local/config-schema`。日志解析器：`/api/adapters/antigravity_local/ui-parser.js`。
- 切换已有员工前，先私下备份原配置及岗位指令，不要提交到 Git。升级 Paperclip 后重新核对依赖版本、运行测试。热重载只刷新入口和 UI 解析器，依赖模块变更后应在无运行任务时重启服务。
