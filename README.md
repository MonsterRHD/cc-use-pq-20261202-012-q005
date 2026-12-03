# 农场遥测可信接收与审计

采集端按预约观测试段回传合成观测帧。中心核对采集端登记、材料代次、时段、序号和观测量范围。同一采集流的乱序帧暂存，只有连续确认后才进入可供报告使用的观测表。发现合法签章下的冲突时，该时段停止新增确认。错过截止的待收帧保留拒收依据。本项目用于安全接收和审计合成读数。

## 环境与使用

Node.js 22.23.4，使用原生 SQLite、HTTP 和密码库，业务运行无需第三方依赖。

```sh
npm test
npm run build
npm run demo
node src/cli.js help
```

演示启动本机回环 HTTP 服务，通过真实请求提交乱序帧，再补齐、结束观测试段并发布报告。独立验证可追溯到原始帧及报告截面。

管理员使用 `key` 与 `init` 生成私有中心材料和账本，以 `operate` 办理登记。输入为规范 JSON（可由 `src/contract.js` 中 canonical 函数生成）。管理员运行的目录应由本机账号独占，中心材料不得交给采集端。

- `add-plot` 接收 plot、label。 `add-source` 接收 source、plot、label、material（32 字节独立合成登记材料的十六进制表示）。
- `open-assignment` 接收 assignment、source、starts、ends、channels、expected。时间用整数 Unix 秒；预期帧数 1 至 180。支持 air-index、soil-index、light-index 三种合成量，允许范围为 0 至 1000。观测时段是左闭右开，等待补收最长到时段结束后 120 秒。
- 本机 `serve` 仅开放 `POST /intake`，使用规范 JSON 和 HMAC 身份绑定。 `outbox` 根据源登记配置提交，配置含 source、epoch、assignment、material、receiptMaterial。最后一项由管理员执行 `receipt-key` 取得的 Ed25519 公钥。每帧含完整范围、观测时刻、序号及前序包摘要。采集端验证中心回执，只有实际接收状态成立才在本机标记确认。中断后可以重送帧或用 `outbox bind` 导入原帧的合法确认。
- `lane`、`packets`、`observations`、`quality`、`monitor` 和 `diagnose` 提供管理端发现缺失与乱序的查询。 `review-anomaly` 保存复核意见，不把曾经冲突的链恢复为可信。
- `preview` 接收 plot、starts、ends。报告必须覆盖完整观测窗，所有预期帧及对应的有效观测量都实际接收，且时段已经封闭。 `publish-report` 使用同样范围和 expectChecksum，报告改变后必须重新预览；已有报告可用 prior 关联。报告撤下或之后状态变化不破坏原有签章事实。
- `historical-report` 按原发布截点重放；`report-bundle` 生成可独立核验的报告及可找到的单帧签章回执。一份离线证明只能证明其给出的证据，离线时不能证明此刻报告未撤下。 `inspect` 独立对照权威记录、接收链与物化观测。 `freeze` 生成私有 SQLite 快照及独立签章清单，`verify-copy` 验证独立快照。

## 离线时段交接核查

每周把各来源的接收凭据带到离线审核机时，交接以“一次核准一个时段的一组序号”为单位办理，每次交接有独立编号、独立快照与生命周期，不同交接分别办理、互不改写。管理员仍通过 `operate` 走项目正常的签章出站流程，审核机只用登记的中心 Ed25519 公开信任材料（`receipt-key` 的公钥；也可用 `public-key <账本> <材料> <输出文件>` 导出 88 位十六进制公钥文件）独立核验。

- 新交接：`operate <账本> <材料> handoff-open <JSON>`，输入 `{handover, assignment, sequences, note?}`；`sequences` 是 1 至 180 的非空不重复整数数组，连续或分散均可，由管理员明确核准。中心按开立时点固化每个序号的承诺与证据：已有连续接收依据的取有效 `accepted` 回执，仅入队暂存的取当时的 `waiting` 回执，账本中尚无该帧的记为 `none`。
- 导出清单：`operate <账本> <材料> handoff-bundle <JSON>`（输入 `{handover}`）返回中心签章的 `handoff-manifest`。清单只含获准序号、帧摘要承诺和必要的中心回执，不含原始帧、观测量读数、采集 HMAC 材料或其它交接编号；可重定向保存后 `chmod 600`。
- 离线核验：`node src/cli.js verify-handoff <中心公钥文件> <交接清单文件> [后补证书文件...]`。核验外层中心签章、每份回执的签章与 `assignment/seq/checksum` 绑定和范围摘要，逐序号给出 `accepted`（已形成中心实收依据）、`waiting`（仅暂存等待）或 `none`（仍无实收依据），并返回 `counts`、后补与封存结论；证据被改动时 `valid:false` 且进程退出码为 3。模块入口为 `src/audit/handoff.js` 的 `verifyHandoff(publicKey, package)`（`src/handoff.js`、`src/reports/handoff.js` 为同一实现的别名入口）。
- 后补：中转人晚取得真实中心回执后，`operate ... handoff-supplement <JSON>`，输入 `{handover, receipt}`，只能针对具名本次交接、且回执序号与摘要必须落在本次核准范围内；回执须能在中心回执账本中核对。同一回执（含开立时已固化的基线回执）重复补报返回 `credited:false`（`already-in-manifest`/`duplicate`），不会反复计作新的中转送达；别次交接范围内的签收不能补到本次交接。成功后返回签章的 `handoff-supplement` 证书，可用 `handoff-supplement-proof` 按补报号单独导出，随旧清单一起送审核机核验。
- 封存：`operate ... handoff-seal <JSON>`（输入 `{handover}`）后交接冻结，拒绝再后补；`handoff-bundle` 随后自带 `handoff-seal` 封存证明，`handoff-seal-proof` 可单独取证书。`handoffs` 与 `handoff` 查询办理记录。
- 旧交接的清单是开立/补报时点的签章快照：之后即使另一轮交接带来更多帧和回执，旧交接的序号范围与审定状态也不会自动变成“已齐”；只有针对该交接的显式后补才会增加其证据。新增交接表与动作完全附加，原普通采集端的 `outbox append/report/send/bind` 与 HTTP 重试不受影响，不参与离线审核时照常发送和重试。

所有读数与标识都是本地合成样本。HTTP 接收面限本机回环，消息签章校验真实性和完整性。采集端 HMAC 材料及中心数据库必须由私有路径保护。报告与账本是独立用途，账本快照含内部数据和登记材料，只提供给系统管理员。
