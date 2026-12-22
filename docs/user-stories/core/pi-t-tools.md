# Pi 项目开发者用户故事

角色定义见 [用户故事角色](../_roles.md)。

## US-PI-001

**在 Pi 中查找并调用单个 skill**

**优先级**：P0

**作为** Pi 项目开发者  
**我希望**查看可用的 t-tools skill 并调用其中一个  
**从而**能在当前会话继续处理手头的任务

### 查看和使用 skill

```gherkin
Given Pi 已加载扩展且 t-tools 源可用
When 我输入 /t-tool 并从列表中选择一个 skill，随后带参数调用它
Then Pi 显示可用 skill，并把所选 skill 和我给出的参数交给当前会话处理
```

### skill 未找到

```gherkin
Given t-tools 源可用
When 我调用列表中不存在的 skill
Then Pi 提示 skill 未找到并显示可用列表
```

### 缺少源配置

```gherkin
Given 项目没有可用的 t-tools 源配置
When 我使用 /t-tool
Then Pi 提示配置 t-tools 源
```

## US-PI-002

**推进任务并恢复人工决策**

**优先级**：P0

**作为** Pi 项目开发者  
**我希望**推进阶段并在返回后处理工作流提出的问题  
**从而**可以中断工作并继续使用已经确定的范围和进度

### 恢复待答问题

```gherkin
Given 我已用任务 ID 和目标启动工作流，当前阶段正在等待我的裁决
When 我退出后重新打开原 Pi 会话，用同一任务 ID 恢复并提交答案
Then Pi 重新显示原待答问题，并使用我的答案继续当前阶段
```

### 阶段缺少必要能力

```gherkin
Given 当前阶段所需的 MCP 能力不可用
When 工作流执行到需要该能力的操作
Then 工作流在当前阶段暂停，Pi 说明缺少的能力并提示如何恢复
```

## US-PI-003

**验收后交付到配置的远端上游**

**优先级**：P0

**作为** Pi 项目开发者  
**我希望**把通过必要验收的阶段交付到项目配置的远端上游  
**从而**能确认哪些变更可以交付，以及什么时候能继续 Demo

### 按阶段逐个交付实现与 Demo

```gherkin
Given 当前分支已配置上游，设计包含一个或多个实现阶段及适用的 Demo 阶段
When 某个实现阶段通过独立验收，并依次完成 t-simplify、t-review --fix（读取前序 t-simplify 报告）与本地 CI 检查
Then 工作流提交并推送该阶段变更，在远端确认后才进入下一个适用阶段
And Demo 阶段通过独立验收后跳过 t-review，经 t-simplify 与本地 CI 检查后推送到同一上游
```

### 验收未通过时阻断交付

```gherkin
Given 当前阶段的独立验收被拒绝或缺少通过证据
When 工作流尝试推进该阶段
Then 工作流停在当前阶段，须等必要验证和独立验收通过后才能进入质量清理与推送
```

### 推送受阻后恢复

```gherkin
Given 工作流在提交变更后遇到推送失败
When 我在原 Pi 会话恢复同一任务并完成推送
Then 工作流沿用该次提交和推送记录，远端确认后才推进
```

## US-PI-004

**从外部产物接管工作流任务**

**优先级**：P0

**作为** Pi 项目开发者  
**我希望**在其它工具完成前置阶段后，用任务 ID 直接在 Pi 继续交付  
**从而**不必重跑已有产物，也不必重新描述目标

### 免目标接管

```gherkin
Given 我已用其它 agent 或 /t-tool 完成该任务的决策、PRD 或设计，产物落在 .ai/ 下
When 我在 Pi 运行 /workflow <task-id>（不带目标）
Then Pi 从磁盘产物推断当前阶段并接管（最深到设计），goal 缺省取产物标题，并提示接管的阶段
```

### 显式目标优先

```gherkin
Given 磁盘上已有该任务的 .ai/ 产物
When 我运行 /workflow <task-id> <goal> 带目标启动
Then Pi 从推断的阶段继续，并在阶段提示中使用我给出的目标
```

### 无产物仍需目标

```gherkin
Given 磁盘上没有该任务的任何 .ai/ 产物
When 我运行 /workflow <task-id>（不带目标）
Then Pi 提示为新任务提供目标，不启动任何阶段
```

## US-PI-005

**按项目路由指南与协议**

**优先级**：P0

**作为** Pi 项目开发者  
**我希望**用项目里的 .agents/t-tools.json 声明本项目适用的指南、协议和本地补充  
**从而**让团队共享同一份路由配置，各成员会话注入一致的提示

### 注入项目路由

```gherkin
Given 项目根目录存在 t-init 生成的 .agents/t-tools.json
When 我使用 /t-tool 或 /workflow
Then Pi 按 project-routing-contract 校验该文件，把解析出的指南与协议映射及本地覆写/追加注入 skill、阶段和只读子会话提示
```

### 指南可覆写，协议只能追加

```gherkin
Given .agents/t-tools.json 声明了 custom.guides.overrides、custom.guides.append 或 custom.protocols.append，目标文件都存在
When Pi 解析项目配置
Then 指南条目按 local: 路径覆写或追加，协议条目只追加，解析结果注入对应提示
```

### 非法配置被拒绝

```gherkin
Given .agents/t-tools.json 含有 custom.protocols.overrides 或指向不存在的目标
When 我使用 /t-tool 或 /workflow
Then Pi 拒绝该配置并提示具体错误，不注入部分结果，t-init 仍可运行以重新生成该文件
```

### 无配置回退默认

```gherkin
Given 项目根目录没有 .agents/t-tools.json
When 我使用 /t-tool 或 /workflow
Then Pi 回退 t-tools 源的默认指南与协议映射
```

## US-PI-006

**向运行中的工作流推送补充指引**

**优先级**：P0

**作为** Pi 项目开发者  
**我希望**在工作流运行期间直接输入补充指引  
**从而**不打断当前阶段就能修正方向或补充要求

### 运行中输入指引

```gherkin
Given 工作流正在运行某个阶段
When 我在原 Pi 会话直接输入一段文本（不是命令）
Then Pi 把该文本作为补充指引注入正在运行的阶段会话：当前回合的工具调用结束后、下一次模型调用前送达，阶段消化指引后重新通过门禁
```

### 阶段间隙排队

```gherkin
Given 工作流处于阶段间隙或等待人工裁决，没有活跃的阶段会话
When 我输入补充指引
Then Pi 提示已排队，并在下一个阶段会话开始时把该指引带入阶段提示
```

### 暂停恢复保留，阶段通过后清空

```gherkin
Given 我推送过补充指引后暂停了工作流
When 我恢复任务
Then 新的阶段会话仍带上未消化的指引；阶段通过后，该指引不再带入后续阶段
```

## US-PI-007

**对当前变更一次性跑质量收尾链**

**优先级**：P0

**作为** Pi 项目开发者  
**我希望**自己完成规划与编码后，用一条无状态命令对当前变更依次运行 t-simplify、t-review --fix 与 t-push  
**从而**不走完整工作流也能拿到与质量阶段同构的收尾保障

### 全链收尾

```gherkin
Given 当前工作树在评审范围内（.ai/ 除外）有未提交变更，且 /workflow 未在运行
When 我运行 /finish
Then t-simplify、t-review --fix（读取前序 t-simplify 报告）与 t-push 依次在各自独立会话执行，远端确认推送后完成通知给出 commit 与分阶段用量
```

### 干净树拒绝

```gherkin
Given 评审范围内没有变更
When 我运行 /finish
Then Pi 提示没有可收尾的变更，不启动任何阶段会话
```

### 中断后整链重跑

```gherkin
Given /finish 在某个阶段被阻塞、中断或问题未作答
When 我再次运行 /finish
Then 整条链从 t-simplify 重新开始，不保留任何恢复状态
```

### 与 /workflow 互斥

```gherkin
Given /finish 正在运行
When 我运行 /workflow
Then Pi 提示等待当前回合或工作流结束，不启动工作流；/workflow 运行期间 /finish 同样被拒绝
```

## US-PI-008

**在独立会话中派发只读 subagent**

**优先级**：P0

**作为** Pi 项目开发者  
**我希望**在单跑 /t-tool 或普通会话中无需安装外部 subagent 扩展即可并发派发只读 scout 与 t-tools 角色子代理，并按需透传调研 MCP  
**从而**在不污染主会话上下文的情况下完成代码搜索整理、独立评审与外部文档调研

### 派发 scout 与 t-tools 只读角色

```gherkin
Given Pi 已加载本扩展并启用 Codemode
When 会话通过 Codemode 调用 tools.t_subagent 并传入 scout 或 t-tools 只读角色任务
Then 每个任务在独立内存会话中并发执行（单批 1-8 个、最多 4 并发），仅暴露 read/grep/find/ls 只读工具
And 指定 t-tools 角色时自动读取并注入 ${T_TOOLS_ROOT}/agents/<role>.md 全文
```

### 未注册角色容错

```gherkin
Given 批量任务中包含未在 ${T_TOOLS_ROOT}/agents/ 注册的角色
When 调用 tools.t_subagent
Then 仅该任务返回 agent "<role>" 未注册 错误，同批其他任务正常返回结果
```

### 按需透传调研 MCP

```gherkin
Given 调研任务设置了 allowResearchMcp: true
When 当前 Pi 会话（项目级 .pi/mcp.json 或全局级 ~/.pi/agent/mcp.json）已配置 context7 或 web-search
Then 子会话通过 Codemode 仅白名单透传 context7 与 web-search，不暴露 figma、chrome-devtools 或其他 MCP
And 若当前会话未配置这两个调研 MCP，则明确提示缺少能力，要求子代理报告缺失而非猜测
```
