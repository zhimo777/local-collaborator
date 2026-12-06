# 协作者（local-collaborator）

dsh-go 手机 App 的「协作者」插件：在对话中投影待办进度、注入一句协作提示，并提供解释风格切换。安装后，输入框上方会出现「协作者」胶囊，对话详情页/「全部功能」里会多一个「任务步骤」面板。

## 功能

1. **投影待办**：把每一步的「已用 / 预计」时长写回 todo 标题（形如 `〔已用 12s / 预计 30s〕`），供 App 的任务浮窗和「任务步骤」面板实时显示进度。
2. **协作提示**：按 `agent-collaboration` 技能注入一句协作提示，规范多步任务的执行节奏。
3. **解释风格切换**：在面板里切换「通俗易懂 / 标准 / 专业精准」，按对话各自保存，没设过的对话回落到全局默认（标准）。

## 目录结构

```
local-collaborator/
├── lib/                 # 插件代码（index.js 主逻辑、busy.js 忙检测）
├── test/                # node:test 单元测试
├── package.json         # 包信息 + dshGo 清单
├── manifest.yaml        # 钩子清单
├── cordis.patch.yml     # bundle 注入补丁
└── 协作者插件-说明与源码.txt   # 设计说明与变更记录（快照）
```

## 安装

把仓库克隆到 dsh-go 插件目录，再挂到 `web` profile：

```sh
P="${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-collaborator"
mkdir -p "$(dirname "$P")"
git clone https://github.com/zhimo777/local-collaborator.git "$P"
dsh plugin --profile web add "$P"
```

装上即生效（清单改动会自动重读；`lib/` 代码改动需在 App「引擎」页重启引擎）。

> 手机本机引擎用的 profile 是 `web`；安装只是建立指向该目录的链接，**目录不能删**。

## 卸载

```sh
dsh plugin --profile web remove local-collaborator
rm -rf "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-collaborator"
```

## 测试

```sh
node --test test/*.test.js
```

## 注意事项 / 已知限制

1. **会占用一点 token**：插件会把一段固定的协作提示注入系统提示词（约 200 字，所有主机都生效），每段对话因此多出一点固定开销；切换解释风格后再追加一小句。投影待办（把「已用 / 预计」写回标题）写的是会话事件，不进模型提示词，不额外花模型 token。
2. **预计时长只是参考**：「预计」来自模型在标题里自己写的估时（如「（约3m）」），是模型自估，经常不准；「已用」是真实墙钟时间，但事件空窗超过 10 分钟会判「疑似挂起」、等待授权类调用（schedule_* / handoff 等）不计入。面板上的进度仅供参考，别当精确计时。
3. **面板与解释风格切换只在 dsh-go 手机 App 里出现**：「任务步骤」面板、「协作者」胶囊、解释风格切换都是 dsh-go 手机原生界面，只在装了 dsh-go 桥接的主机（手机本机引擎）显示；在 Harness 网页版 / 桌面端这些界面不出现，只剩「注入提示 + 投影待办」这类引擎侧功能。

## 许可证

MIT
