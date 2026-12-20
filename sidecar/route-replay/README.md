# 旁支功能：种子路线回放与提交实验

这是一个与桌面主程序构建、打包、运行相互独立的旁支目录。它把本次逆向验证过的流程固化下来：

1. 使用仓库自带的 `route-editor/route-math.js` 重新生成带随机种子细节的奉贤 2 km 路线；
2. 把生成的 GCJ-02 经纬度点转换成 `insertFinishRunning` 的 `data`；
3. 通过正在运行的 `SHNU-CampusRun` 小程序的本地 CDP 调试上下文，将每一组路线分别提交一次；
4. 逐次记录服务端返回、完成次数、总里程、历史记录与服务端最终落库的轨迹。

完整逆向过程、接口字段、实测响应与验收结果见 [REVERSE-NOTES.md](REVERSE-NOTES.md)。

## 适用范围

- 目标：`wx793a91cb16d89ad0`「体锻打卡」，2026-12-20 抓取到的运行库缓存版本为 36。
- 前提：`SHNU-CampusRun` 正在运行，已登录可用账号，并且小程序调试桥就绪（默认 `ws://127.0.0.1:62000/browser`）。
- 该目录不会修改 Go/TypeScript 主程序，也不会进入 `SHNU-CampusRun.exe` 的构建产物。
- 服务端接口属于外部黑盒；版本更新后应重新确认字段与行为。

## 目录

```text
sidecar/route-replay/
├── README.md             # 本说明
├── REVERSE-NOTES.md      # 接口逆向记录与实测数据
├── generate_routes.js    # 本地确定性路线生成器（无网络）
├── submit_routes.py      # 默认 dry-run 的提交与核对工具
├── requirements.txt      # Python 依赖：websocket-client
└── .gitignore            # 忽略本地输出 out/
```

## 环境

- Node.js 18+（已在 Node 24 验证；无额外 npm 依赖）
- Python 3.10+
- Python 包：`python -m pip install -r sidecar/route-replay/requirements.txt`

以下命令均从仓库根目录执行。

## 第一步：生成路线

```bash
node sidecar/route-replay/generate_routes.js
```

默认生成 5 组，种子为 `20261221` 到 `20261225`，输出：

```text
sidecar/route-replay/out/groups.json
sidecar/route-replay/out/route-01-seed-20261221.json
...
sidecar/route-replay/out/route-05-seed-20261225.json
```

可调参数：

```bash
node sidecar/route-replay/generate_routes.js \
  --count 5 --start-seed 20261221 --output sidecar/route-replay/out
```

生成器与桌面端的随机种子路线使用同一个引擎和参数：

- 输入：内置奉贤 103 点 WGS-84 骨架；
- 输出坐标：GCJ-02；
- 目标距离：2.06 km；
- 平均配速：4 分 15 秒 / km；
- 采样间隔：1 秒；
- 速度扰动 7%、横向漂移 0.9 m、单步上限 6.5 m，开启真人加减速曲线；
- 桌面端随机种子范围为 `10,000,000..99,999,998`，生成器强制种子落在此范围内。

每组输出包含 `points`（仅 `latitude`、`longitude`）、`summary`、坐标 SHA-256。因为配速微波动会改变总秒数，不同种子的点数不固定为 523，但都会在约 2.05 km、520–526 点附近。

生成阶段还会拒绝以下异常样本：

- 点数异常或 `points` 数量与 `summary.pointCount` 不一致；
- `appDroppedOver7m != 0`、`appRejectedSteps != 0` 或最大单步超过 6.5 m；
- 坐标越界、非有限数，或多组路线坐标完全相同。

## 第二步：检查计划（默认 dry-run）

```bash
python sidecar/route-replay/submit_routes.py \
  --groups sidecar/route-replay/out/groups.json
```

不带 `--submit` 时不会连接 CDP，也不会向服务端发送任何请求。它只验证五组数据并打印种子、点数、里程、最大步长等摘要。

## 第三步：逐组真实提交

确认当前账号、目标与次数符合预期后：

```bash
python sidecar/route-replay/submit_routes.py \
  --groups sidecar/route-replay/out/groups.json \
  --submit
```

默认按顺序处理全部组，每组只发一次。`--submit` 才会产生写入；脚本**不会自动重试**任何不确定的请求，以免一次超时变成两次计数。

可选参数：

- `--limit N`：只处理前 N 组；
- `--start-at N`：从第 N 组（1-based）开始；
- `--mileage 3.3`、`--total-time 19`、`--speed-allocation 0`：提交模板元数据，默认值来自已确认成功的历史 payload；
- `--interval 0.8`：成功请求之间的间隔秒数；
- `--url ws://127.0.0.1:62000/browser`：本地 CDP 地址；
- `--output DIR`：证据输出目录。

注意：`--start-at 2` 不会查询上一次运行到哪里，只负责从指定组开始。重复运行同一段会再次增加服务端计数。

## 实际发送的请求

脚本在运行中的小程序 `appContext` 内读取当前 `wx.getStorageSync("id")` 与 `"recordId"`，只把它们保存在浏览器内存中并发送：

```http
POST https://cpapp.1lesson.cn/api/route/insertFinishRunning
content-type: application/json;charset=UTF-8
```

```json
{
  "userId": "<live mini-program storage>",
  "runningRecordId": "<live mini-program storage>",
  "mileage": 3.3,
  "speedAllocation": 0,
  "totalTime": 19,
  "data": [
    {"latitude": 30.8372014, "longitude": 121.5166088},
    {"latitude": 30.8372134, "longitude": 121.5166405}
  ]
}
```

`data` 是该组生成的完整点列，只投影 `latitude` / `longitude`，不带生成文件中的 `timestampMs`、速度或海拔。

## 输出与脱敏

每次 `--submit` 在 `sidecar/route-replay/out/submissions-<UTC时间>/` 下留下：

- `baseline.json`：提交前的累计完成次数、累计里程、历史行数等聚合信息；
- `results.partial.json`：每个已完成请求的时间、HTTP 状态、响应体、点数及该次提交后的计数；
- `after.json`：最后一次提交后的最终计数与历史摘要；
- `summary.json`：全流程汇总及服务端 `selectRunningPath` 回读轨迹与各组生成坐标的精确比较；
- `progress.json`：阶段状态，便于判断是否在某个请求后中止。

落盘内容不含 `userId`、`runningRecordId`、微信票据、Cookie 或账号信息；账号标识仅在实时小程序上下文中用于构造请求。`out/` 已被旁支目录的 `.gitignore` 忽略。

## 2026-12-20 实测基线

仓库默认奉贤路线（seed `20261201`）和运行目录路线（seed `18151095`）此前都用于验证过坐标与提交格式。真实提交以及随后测试结果：

- 最初真实提交：服务端保存 523 点，与本机 seed `18151095` 生成路线逐点相同；
- 相同历史记录与轨迹再次提交：完成次数 14 → 15，累计里程 31.03 → 34.33；
- 五组新种子 `20261221..20261225` 分别提交一次：完成次数 15 → 20，累计里程 34.33 → 50.83；
- 五次均 HTTP 200、`status: "success"`、`kinestate: 2`、`dateState: 0`；
- 列表仍只有 15 行，当日成功记录的最后结束时间更新为 `23:18:10`，说明更新原记录并重复累计；
- 第五次提交后，服务端保存的 526 点轨迹与 seed `20261225` 的生成路线逐点完全相等；前四组均不匹配，说明每次提交覆盖上一条路径。

五组的具体点数、里程、步长校验与逐步响应见 [REVERSE-NOTES.md 第 8 节](REVERSE-NOTES.md#8-后续实测最终提交接口会重复计入2026-12-20-2311)。

## 故障处理

- 无法连接 `127.0.0.1:62000/browser`：先在桌面助手中重新打开目标小程序，等待其显示就绪。
- `missing id or recordId in mini-program storage`：小程序未完成学号登录，或尚未存在可取回的历史 `runningRecordId`。
- 返回非 `success` 或网络超时：脚本立即停止、不重试；先查看 `progress.json` 与 `results.partial.json`，再通过历史/统计接口确认服务端是否已计入，之后才决定从哪个种子继续。
- 想完全离线复现：只运行 `generate_routes.js`；它不读取账号、不访问网络。
