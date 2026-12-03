# 门诊楼蓝牙引导标识的分区换线

## 现场资料

这里的设备及业务记录均为合成数据，供本机联调。每个数据流内的来件顺序以文件为准，设备原始读数和不同终端的时序字段各自保留。

`maps` 给出各版本的走廊边、通行方式及安全协助点。`radios` 对应现场点位与广播身份，同一广播可能被两个邻近点接收到。`sightings` 是一次手机扫描中可见的广播，`rssi` 仅表示信号强度。`gatewayReports` 中配置回执和现场巡检是两类独立来件，地点以 `site` 标识。`closures` 记实际关闭生效区间，区间用相对演练时刻的秒数表示。
边是双向的，无障碍行程排除 `stairs`。 `plans.transitionSites` 标明导诊已批准两版可用的公共接续点。`checks` 为人工巡查的通行记录，协助点 `help`可办理人工接续。
各版 `valid` 是手机可离线依赖的时间范围，关闭通道的事实在联机时即时使用。服务需要对无法收到离线临时关闭通知的地点提供安全提示。

`clientWire` 的 v1 只接收完整包，v2 可接收某个 `sector` 的变更。`fieldClosures` 包含不同现场来源的实际关闭与恢复，`approvals` 确认能供接力的公共点。手机本地保存的 `bundle` 指向最后一次完整导览包，其中的 `reach` 是前台已发出的可离线到达承诺。恢复来件只对明确地点与原关闭单有效。

## 运行

使用 Node.js 24 与 npm，无需安装第三方服务或 npm 包。用以下命令查看设备来件并检查资料和联调发送端。

    npm test
    node tools/device-feed.mjs show inputs.json gatewayReports

发送端接收 JSON 文件中的对象数组。每次请求向提供的本机地址发送一个 `{stream, record}` JSON。使用 `send` 动作，并在流名后传入本机接收地址，即可将来件依文件顺序逐条送达。接收端的非 2xx 响应会停止发送。

## 本地终端通讯

设备替身监听本机回环地址。可在不同终端分别运行，端口 0 时输出系统分配的端口。

    node tools/fixture-peer.mjs inputs.json

通讯使用 TCP，一行一个 UTF-8 JSON 对象。来件流可按记录偏移读取，相同偏移重复读取得到相同记录。发给替身的请求包含 `op`、`stream`、`offset`、`limit`。读取用 `op=poll`，`offset` 从 0 开始，`limit` 是本次最大记录数。设备逐行返回 `kind=input`、`stream`、`offset` 与原 `record`。一页最后以 `kind=end` 返回 `next` 与 `complete`。偏移只是传输位置，各现场设备的消息身份以资料字段为准。

发出控制或办理送达命令时使用 `op=command`，附请求 `id` 与业务 `data`。终端把收到的原命令写到标准输出，并回复同一 `id` 的 `kind=transport-ack`。该收讫回执仅表示终端收到字节。业务状态、动作结果或实物证明仍以对应现场来件为准。

可把不同时间到达的记录放在一个文件的不同数据流中，也可为各设备进程提供不同资料文件。替身只交换所给来件，不推导设备动作或业务结果。基线测试会启动本机 TCP 及 HTTP。

## 现场导诊服务

`src/` 是不依赖第三方包的 Node.js 现场服务，按时基 `at`（相对演练时刻的秒数）做纯函数决策，便于按资料时序复现。

- `src/domain.mjs`：纯领域逻辑——信标定位、BFS 路由与可达分量、现场关闭状态机、离线安全判断、网关覆盖闸门、平面有效时段。
- `src/service.mjs`：`FieldService`，来件入库、联机/离线引导、前台接力、临时开放、管理视图与可追查审计。
- `src/http-server.mjs`：手机侧与网关侧共用的 HTTP JSON 接口。
- `src/peer-collector.mjs`：按 TCP 行 JSON 协议从设备替身分页 `poll` 来件、下发 `command`。
- `bin/server.mjs`：启动入口，支持 `--seed` 灌基线、`--peer`/`--streams` 采集替身。

### 关键现场规则

- **定位只做集合推断**：同一广播覆盖两个邻近点时，强信号只证明在覆盖范围内；候选不唯一就返回 `relocalize`，`rssi` 仅留证。网关实测在播别的平面、且该广播在当前平面无落点的信号按越界覆盖剔除；跨平面公共点（如 `help`）保留本平面落点。
- **旧行程承诺保留**：新计划到达不会假设手机已通过旧路口，也不会自动搬走旧目的地；只在 `plans.transitionSites` 批准的公共接续点，且设备观测、路口可达、覆盖确认都成立时才换线，返回 `transfer` 并带 `commitment`。
- **无障碍承诺**：路由排除 `stairs`；电梯关闭导致无接续时返回 `assist`，指引到实际可达的 `help` 人工协助点。
- **现场关闭是物理事实**：关闭状态按边存储并保留分区来源（相邻楼层可收到不同封路/恢复信息）；`reopened` 只对同地点、同关闭单、同分区的有效单据生效，否则拒收并入审计。
- **新开路线覆盖闸门**：被换线计划引用的新平面，其路线途经信标点必须有 `field-scan` 实测确认；`ack` 新版但现场仍旧版的网关标记为 `quarantined`，相关路口隔离，不经过该处的路线照常服务。
- **离线安全**：离线引导只依据已签发 `bundle` 与平面 `valid` 时段；bundle 之后可能发生的关闭一律视为不确定边，不得作为唯一出口，必要时返回 `offline-limit` 并告知人工接续方式，响应始终带 `publication`（发布号、分区、有效时段）。
- **两类客户端**：v1 只收完整包，`change` 半包增补被记为待接力；v2 联机时按 `sector` 取修订。前台接力需地点经观测确认且匹配 `approvals`，跨区只能从确认的公共点接；撤回后用 `handoff/evaluate` 分辨 `awaiting-staff` 与 `route-available`，并保留上次受阻说明。
- **审计**：每次来件入库与每个决策都写追加式审计，决策带 `basis` 依据快照（观测、关闭、网关证据、来源偏移），用 `auditId` 串联。

### HTTP 接口

| 方法与路径 | 用途 |
| --- | --- |
| `POST /ingest` | 接收 `{stream, record}` 来件（与 `device-feed send` 同路径），202 采纳、422 拒收 |
| `POST /guidance` | 联机引导，决策为 `continue`/`transfer`/`assist`/`relocalize` |
| `POST /offline-guidance` | 离线引导，带 `publication` 与不确定边说明 |
| `POST /relay` | 前台办理有地点约束的接力 |
| `POST /handoff/evaluate` | 临时调整撤回后分辨等待人工或可继续 |
| `POST /areas/open` | 凭可证实证据临时开放区域 |
| `GET /publications` | 每个在用发布支撑的客户端、分区、有效范围 |
| `GET /gateways` | 网关签收版本、现场实测版本与隔离路口 |
| `GET /trip/:id` | 找回行程，含接力状态与上次受阻说明 |
| `GET /audit?type=&trip=&limit=` | 可追查审计查询 |

### 运行示例

    node bin/server.mjs --http 8080 --seed inputs.json
    node tools/split-fixture.mjs inputs.json .tmp/fixtures
    node tools/fixture-peer.mjs .tmp/fixtures/gateway.json 8123
    node bin/server.mjs --http 8081 --peer tcp://127.0.0.1:8123

`npm test` 包含领域单元测试、HTTP 端到端（两类手机端协议）与双 TCP 替身联调（手机侧 + 网关侧，含分页重连与命令收讫）。
