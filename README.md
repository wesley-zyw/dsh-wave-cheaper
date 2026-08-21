# dsh-wave-cheaper

DeepSeek Harness 插件：**波峰时段自动暂停、波谷时段自动恢复**的 LLM 调用门控，用于节约 API 成本。

DeepSeek 官方定价（[模型 & 价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)）：

> 空闲时段价格为高峰时段价格的一半。高峰时段为北京时间 9:00 - 12:00、14:00 - 18:00（其余为空闲时段）。

例如 `deepseek-v4-flash`：输入（缓存未命中）高峰 3.0 元 / 百万 tokens，空闲 1.5 元；输出高峰 9.0 元，空闲 4.5 元。把 LLM 调用集中到空闲时段，费用直接减半。

## 功能

- **新任务默认不抢跑**：在高峰时段创建新任务（发送消息、创建 goal、启动子 agent）后，任务不会调用任何模型接口，等待波谷到来自动启动。
- **运行中自动暂停**：波谷启动的任务运行到波峰时刻后，会在下一个 step 边界自动暂停（进行中的单次请求/工具调用自然完成后停住，不浪费已开始的调用），工作不会丢失。
- **波谷自动恢复**：到达空闲时段后，所有被暂停的 agent 自动收到恢复消息并继续执行。
- **全 agent 覆盖**：根 agent 与运行时子 agent（`subagent`/`subagent_fork`/workflow/ralph）都在门控范围内。
- **人工干预**：随时可以强制暂停 / 强制运行 / 恢复自动（命令 + 工具两条路径，见下）。
- **崩溃/重启安全**：被暂停的任务（inbox 消息）通过会话日志持久化，进程重启后门控自动重建；手动覆盖状态持久化到 `$DSH_HOME/wave-cheaper/state.json`。

## 安装

```sh
# 在本插件目录外执行（把 <path> 换成 dsh-wave-cheaper 的绝对路径）
dsh plugin --profile web add <path>/dsh-wave-cheaper
```

> 国内网络可用 `npm` 配置镜像；GitHub 安装方式见下文「从 Git 安装」。

安装后 **重启** 目标 profile（`dsh web` / `dsh --profile web`），然后打开 Web UI：

```sh
/wave status
```

## 使用

### 页面状态徽标（Web UI）

Web 界面（`dsh web`）的**输入框工具栏**会显示一个精简状态徽标（`conversation.input.left` 槽位），每 30 秒自动刷新（切回标签页时立即刷新）：

- 🟢 **空闲**：空闲时段，正常执行（价格减半）
- 🔴 **高峰**：高峰时段，任务会被自动暂停
- 🟡 **强制暂停** / 🔵 **强制运行**：人工干预中
- 已暂停任务数 > 0 时显示 `· N`；悬停可查看完整详情（窗口、本地时间、下次切换、覆盖状态）

数据来自宿主进程的同源接口 `GET /wave/status`（仅 Web profile 注册，headless 无此路由）。

### 命令（人类直接使用）

| 命令 | 效果 |
|---|---|
| `/wave status` | 查看当前时段、高峰窗口、时区、手动覆盖、被暂停的 agent 与统计 |
| `/wave pause` | 强制暂停：忽略时段，全部暂停直到手动恢复 |
| `/wave resume` | 强制运行：忽略高峰时段，立即恢复执行 |
| `/wave auto` | 回到自动跟随时段 |

### 工具（模型可调用）

- `wave_status` — 同 `/wave status`。
- `wave_pause` / `wave_resume` — 仅当用户在当前轮次直接提出要求时可用（模型不能自己暂停自己的任务）。

## 配置

在 profile 的 `cordis.patch.yml` 中覆盖（默认值即官方高峰时段，一般无需修改）：

```yaml
# 覆盖示例：改到 13:00-15:00 单一窗口
- id: wave-cheaper
  config:
    timezone: 'Asia/Shanghai'
    peakWindows:
      - start: '13:00'
        end: '15:00'
    enabled: true
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 时完全停用（门控、定时器、手动控制均不生效） |
| `timezone` | `Asia/Shanghai` | 高峰窗口所在的 IANA 时区 |
| `peakWindows` | `09:00-12:00`、`14:00-18:00` | 半开区间（`end` 不包含）；`end <= start` 表示跨零点（如 `22:00 -> 02:00`） |
| `wakeMessage` | 见 `cordis.patch.yml` | 自动恢复时注入 agent 的消息文本 |
| `checkIntervalSeconds` | `60` | 心跳间隔（10–3600），用于修复休眠/时钟跳变导致的定时器漂移 |

## 双面结构（host + client）

本包是双面插件：`package.json` 声明 `dsh.client`（platform: web）并导出 `./client`，因此一个 bundle 同时携带 host 逻辑与浏览器逻辑。

- **host 半**（`lib/index.js`）：`agent/pre-step` 门控、边界定时器、`/wave` 命令与工具、`GET /wave/status` 路由、持久化。
- **client 半**（`lib/client.js`）：手写的 `window.__ModuleLoader__.load(...)` 格式浏览器 bundle（无构建步骤），注册输入框状态徽标，轮询 `/wave/status`。
- 无需额外安装 client 包；`dsh plugin add` 后重启 profile 即生效。

## 工作原理（给开发者的摘要）

插件挂在 **host 平面**，监听每个 agent 的 `agent/pre-step` waterfall（agent loop 在每次构造模型请求前都会触发，根 agent 与子 agent 一致）：

1. 门控生效（`enabled && override != force-run &&（force-pause || 当前为高峰）`）时，把该 step 从 inbox 认领的消息**持久化放回** inbox（`agent/inbox/spliced` 事件，重启可恢复），然后返回 `{ kind: 'reject' }` 关闭该 step —— **不会产生任何 LLM 调用**。
2. 被暂停的 agent 记入内存集合，并只保留一个「下一时段边界」定时器；到达空闲时段后对每个仍待处理的 agent `followup()` 一条 `source: plugin` 的恢复消息，任务无缝继续。
3. 特殊处理：带 `goal` 轮次来源消息的 step 用「空 enter」而非 reject 关闭，并把 goal 消息放回 next-turn —— 因为 `dsh-goal-round-driver` 会把「观察到 goal 轮次被拒」视为提示词被拒并 block 该 goal；这样 goal 轮次只是顺延到波谷。
4. 心跳（默认 60s）对账定时器，机器休眠后也能在波谷恢复。
5. 手动覆盖持久化在 `$DSH_HOME/wave-cheaper/state.json`（原子写入）。

## 从 Git 安装

```sh
dsh plugin --profile web add github:<owner>/<repo>
```

Git 安装获取的是源码；本包提供自包含的 `prepare` 脚本（`npm run build`，仅依赖 devDependencies 中的 TypeScript）。pnpm ≥10 默认拦截 Git 依赖的构建脚本，第一次 `add` 会失败并打印需要放行的包名，按提示在 profile 的 `pnpm-workspace.yaml` 添加后重试：

```yaml
allowBuilds:
  dsh-wave-cheaper: true
```

只对信任的仓库放行（安装时会执行包内代码）。也可以直接发布 npm 包或用 `pnpm pack` 产物安装，则无需任何构建放行。

## 开发

```sh
npm install        # 安装 devDependencies（TypeScript + 类型）
npm run build      # tsc 编译 src/ -> lib/
npm test           # node --test 运行 schedule 纯逻辑单元测试
```

## License

MIT
