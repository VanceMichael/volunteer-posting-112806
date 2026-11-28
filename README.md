# 驻地志愿服务的双向调岗与补助衔接

本地资料使用合成业务编号和样例值。对接方服务以 HTTP 重放收件、查询和回执，可用于离线联调。

## 服务组成

- `index.mjs`：调岗、到离岗与补助服务（本仓库主服务）。`npm start` 启动，默认 `http://127.0.0.1:8080`，可用 `PORT` 改端口，`PARTNER_BASE` 指定对接方地址（默认 `http://127.0.0.1:4100`）。
- `sim/partner.mjs`：对接方（站点宿管、月度凭条）的离线联调重放。`npm run partner` 启动，默认 `http://127.0.0.1:4100`，可用 `PORT` 更改端口。
- `npm test`：运行全部测试（对接方协议、领域规则、端到端流程）。

使用 Node.js 22.23.4，依赖均为标准库。

## 角色与请求头

演示环境用请求头表明身份（正式环境应替换为登录态）：

- 项目办：`x-role: office`
- 站点：`x-role: station` + `x-station: XA`
- 志愿者：`x-role: volunteer` + `x-actor: V1`

缺省按项目办处理，方便本地联调。

## 业务规则落点

- 人员归属只能经调岗流程变更，服务不提供直接改人员部门的写接口，避免“只改人员表”导致原站排人接岗、新站无处签到。
- 申请分单人跨站调动（`transfer`）与两人互换（`swap`，须互为原岗与目标岗）。同一人同时只能有一个进行中的申请。
- 接收站发出承诺前核对：岗位资格（技能覆盖岗位需求）、拟入岗时段床位（现住户有计划释放；宿管接口为准，本地台账兜底；他站不可代为确认）。承诺带有效期，到期自动失效。
- 关键承诺齐备后才向两人确认（自动）。任一方在承诺达成前退出或失去岗位条件，整个申请作废，另一方不会被默认为仍同意单人调动，需要单人调动只能重新申请。
- 承诺发出后原站保障交接期：新站未签到前，清除派值或住宿的请求一律拒绝（`POST /stations/:station/posts/:post/release` 返回 409）。
- 部分承诺失效（到期、宿管撤回、资格变化）时进入重新协调；另一床位的就绪不会自动替换已知情同意的范围——范围有变更时申请进入 `awaiting-reconfirm`，须项目办明示确认。
- 离岗、到岗确认由各自站点上报，可能先收到第二份。未见离岗时到岗证明仍可登记，待核区间在 `GET /office/pending` 对项目办可见。
- 两边回报矛盾（到岗早于离岗）时标明需要找哪边更正；未定期间实服务补助只发无争议部分，争议日暂扣。项目办也可直接核实（`POST /office/moves/:ref/verify`），核实结论优先于站点回报。
- 已核定月份到账后发现两站都有申报：`POST /office/settlements` 保留旧凭条，按实付（实际服务天数 + 有保障的途中天数）出具差额处理，重复结算不会重复出差。
- 票据按原行程（申请记录）核对，实际报到前已产生的票据不因岗位失效改变口径；票据只属本人，不存在自动报销给另一人的路径。交通费与服务补助分列，不当作已发服务补助。
- 站点只能看本站的安排（释放日期、拟接任、需补证明的事实），志愿者的个人票据细节仅本人与项目办可见。

## 补助口径

- 服务日按当地日期，同一志愿者一天至多归一站，每日 6500 分（随 `fixtures/postings.json` 的 policy 解析）。
- 已批准调动的途中服务间隔，前两天走项目办保障，每日 6500 分；超出部分不保障、不计发。
- 到离岗重叠的争议日暂扣，待更正或项目办核实后按实结算。
- 交通费按票据对应本人、行程和币种发放，与服务补助分列。

## 接口一览

项目办：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/office/moves` | 受理申请（`transfer` 或 `swap`，支持 `legs` 或 `people+posts` 写法） |
| GET | `/office/moves` / `/office/moves/:ref` | 申请列表 / 详情（承诺、到离岗、历史） |
| POST | `/office/moves/:ref/confirm` | 范围变更后的明示确认 |
| POST | `/office/moves/:ref/revalidate` | 重新核对承诺（宿管撤回、资格、到期） |
| POST | `/office/moves/:ref/verify` | 到离岗核实，结论优先于站点回报 |
| GET | `/office/pending` | 待核区间、回报矛盾、待协调事项 |
| GET | `/office/subsidies/:person/:yearMonth` | 月度补助核算（分站、途中、暂扣） |
| POST | `/office/settlements` | 差额处理（保留旧凭条，按实付） |
| GET | `/office/settlements` | 差额处理记录 |
| POST | `/office/people/:id/skills` | 更新岗位条件，失去资格的承诺随即失效 |
| GET | `/office/people/:id/tickets` | 个人票据（项目办） |
| GET | `/office/events` | 操作日志 |

站点（`:station` 须与 `x-station` 一致）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/stations/:station/offers` | 发出接收承诺（核资格、核拟入岗时段床位、带有效期） |
| POST | `/stations/:station/offers/:ref/withdraw` | 撤回本站承诺 |
| POST | `/stations/:station/arrivals` / `departures` | 到岗 / 离岗确认（各站报各站的） |
| POST | `/stations/:station/corrections` | 更正本站原回报（`supersedes` 指明原记录） |
| GET | `/stations/:station/schedule` | 本站安排：释放日期、拟接任、需补证明的事实 |
| POST | `/stations/:station/posts/:post/release` | 清除派值（新站未签到时 409，交接期保护） |
| POST | `/stations/:station/housing/:bed` | 登记本站床位本地台账（宿管接口无此床位时兜底） |

志愿者（`:id` 须与 `x-actor` 一致）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/volunteers/:id/status` | 当前申请状态、下一步去哪儿、还能不能撤回 |
| POST | `/volunteers/:id/withdraw` | 承诺达成前撤回（互换整体作废） |
| GET/POST | `/volunteers/:id/tickets` | 个人票据查询 / 提交（按原行程核对） |

## 联调示例

```bash
npm run partner &          # 对接方，127.0.0.1:4100
npm start &                # 主服务，127.0.0.1:8080

# 项目办受理互换
curl -X POST localhost:8080/office/moves -H 'content-type: application/json' \
  -d '{"ref":"MV9","kind":"swap","people":["V1","V2"],"posts":["C01","C12"],"aim":"2026-12-28"}'

# 两站分别发出承诺（第二份齐备后自动向两人确认）
curl -X POST localhost:8080/stations/XA/offers -H 'content-type: application/json' \
  -H 'x-role: station' -H 'x-station: XA' \
  -d '{"ref":"OXA","move":"MV9","post":"C01","volunteer":"V2","bed":"BA1","expires":"2026-12-29"}'
curl -X POST localhost:8080/stations/XB/offers -H 'content-type: application/json' \
  -H 'x-role: station' -H 'x-station: XB' \
  -d '{"ref":"OXB","move":"MV9","post":"C12","volunteer":"V1","bed":"BB8","expires":"2026-12-29"}'

# 志愿者查看下一步
curl localhost:8080/volunteers/V1/status -H 'x-role: volunteer' -H 'x-actor: V1'
```

## 业务资料

- `fixtures/postings.json` 保存岗位、床位及规则。
- `fixtures/movements.json` 保存两站承诺和回报的先后记录（端到端测试按此回放）。

对接路径与回执字段见 `fixtures/partner-http.json`。`sim/partner.mjs` 按各路径记录和顺序返回样例响应，对同一路径重复访问会依次读到下一条，最后一条会保留。`GET /health` 查看对接方是否可用，`GET /__simulation/requests` 查看发给对接方的请求，`POST /__simulation/reset` 清空近期请求和重放位置。
