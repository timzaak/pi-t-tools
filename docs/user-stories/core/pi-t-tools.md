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

### 实现与 Demo 分批交付

```gherkin
Given 当前分支已配置上游，设计包含实现和 Demo 阶段
When 全部实现阶段通过独立验收，质量检查和适用的本地 CI 检查通过
Then 工作流提交实现变更，在远端确认后才进入 Demo
And Demo 通过独立验收和交付检查后，Demo 变更推送到同一上游
```

### 验收拒绝或证据失效

```gherkin
Given 当前批次的独立验收被拒绝，或验收后有改动使原证据失效
When 工作流尝试交付该批次
Then 工作流须等必要验证和独立验收通过后才能推送该批次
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
