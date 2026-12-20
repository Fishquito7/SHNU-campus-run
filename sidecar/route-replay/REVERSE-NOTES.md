# 「体锻打卡」跑步时段与每日次数校验逆向记录

> 本文件是旁支功能 `sidecar/route-replay/` 的逆向底稿；可复现的生成、dry-run、提交与证据格式见 [README.md](README.md)。

记录时间：2026-12-20 22:49–22:55（UTC+08:00）

目标小程序：`wx793a91cb16d89ad0`（「体锻打卡」），运行库缓存版本 **36**

目的：确认项目「06:00–20:00、每日一次」规则由哪个接口下发或校验，供后续维护使用。

> 本文只记录接口事实与可复核的只读观测。账号标识、姓名、学号和票据不写入仓库。

## 1. 结论摘要

1. **跑步入口的资格门禁是 `POST /api/route/selectStudentRunningRecord`。** 首页每次 `onShow` 以及点击「开始跑步」时都会带 `userId` 调用它。客户端只认返回的 `data.type`：**7 或 8 才允许进入 `pages/run/index`**，其余值只弹窗显示 `data.resultMsg`。
2. **时段限制由服务端裁决。** 本次在 22:52 实测，该接口返回 `type: 5`、`resultMsg: "不在跑步时间内"`。客户端业务代码中没有用 `Date.getHours()` 或 `joggingStartTime` / `joggingEndTime` 做本地时段判断。
3. **规则参数由项目接口下发。** `POST /api/student/selectAllProject` 和 `GET /api/project/selectProjectMessage` 都返回当前项目的 `joggingStartTime: "06:00"`、`joggingEndTime: "20:00"`、`projectStartTime`、`projectEndTime`、`triesLimit` 等字段。跑步页只使用其中的 `campus`、`manTotalMileage`、`girlTotalMileage`；时段字段没有被客户端拿来放行。
4. **「每日一次」没有独立的客户端校验函数。** 客户端在进入跑步页前只调用上面的资格门禁；历史页另调统计接口和记录列表接口，但只用于展示。因此每日成功次数限制应同样在服务端、以该资格门禁的响应为首要表现。**当前账号今天已经成功提交，但在 22:52 仍先收到 `type: 5`**，说明本次观测条件下时段检查先于「今日已完成」分支返回；后者的确切 `type` / 文案尚未在允许时段内直接观测，不能把猜测值写成事实。

## 2. 样本与提取

- 运行实例：`SHNU-CampusRun v2.0.4`，使用本机已登录的微信账号；本次无需重新扫码。
- 缓存包：`data/runtime-profile-.../users/.../applet/packages/wx793a91cb16d89ad0/36/__APP__.wxapkg`。
- 原始缓存包：`V1MMWX` 头，`1,459,602` 字节，SHA-256 `e9d38ae83eac90eb126b021411ab478e0342cfd78752bc2c2ddc227f1a69f6fc`。
- 按微信 PC 端 wxapkg 的 AES-256-CBC + 逐字节 XOR 方式处理后，得到 54 个条目的包；其中 `app-service.js` 为 `182,573` 字节，SHA-256 `a87cea84ed146436e02979e292096b76e20b8dcf3b34eb5f751f40c4e85a0b98`。
- 解出的第三方代码只放在工作区之外的临时分析目录，未提交到本仓库。下文行号指原始解包出的 `app-service.js`（压缩后的行号）。

## 3. 入口门禁：时段与次数的主校验点

### 3.1 接口

```http
POST /api/route/selectStudentRunningRecord HTTP/1.1
Host: cpapp.1lesson.cn
Content-Type: application/x-www-form-urlencoded

userId=<当前登录用户标识>
```

- 接口封装：解包 `app-service.js` 第 1473 行，`accomplishRun`。
- 请求封装：同文件第 1497 行，统一拼上 `baseUrl`；第 1500 行显示 develop / trial / release 均为 `https://cpapp.1lesson.cn`。
- 调用点：首页 `pages/index/index`，同文件第 1512 行。

### 3.2 首页判定逻辑（第 1512 行）

`onShow`：调用 `accomplishRun({ userId: wx.getStorageSync("id") })`，把 `data.resultMsg` 写入按钮文字 `data.start`。

点击「开始跑步」`toRun`：

```js
accomplishRun({ userId: wx.getStorageSync("id") }).then(function (res) {
  var msg = res.data.resultMsg;
  page.setData({ start: msg });
  if (res.data.type == 7 || res.data.type == 8) {
    wx.setStorageSync("runtype", res.data.type);
    wx.navigateTo({ url: "../run/index" });
    if (res.data.type == 8) {
      wx.setStorageSync("recordId", res.data.recordId);
    }
  } else {
    wx.showModal({ title: "提示", content: msg, showCancel: false });
  }
});
```

`type == 8` 对应新开跑，`type == 7` 对应继续未完成的跑步（`pages/run/index` 的 `initRun` 对 8 显示「开始跑步」，其他值显示「继续跑步」，7 时读取 `selectContinueRunningData`）。客户端自身没有日期、小时、成功次数或 `triesLimit` 的判断。

### 3.3 本次实时响应

在既有账号已登录、小程序版本 36、首页 `pages/index/index` 的条件下，通过临时只读请求日志捕获：

```json
{
  "status": "success",
  "data": {
    "type": 5,
    "resultMsg": "不在跑步时间内"
  }
}
```

HTTP 状态 200，响应时间约 22:52（UTC+08:00）。同时页面 `data.start` 为 `"不在跑步时间内"`。这证明**时段拦截发生在点击进入跑步页之前，由服务端状态接口决定，而不是定位 Hook 或客户端按钮状态决定**。

## 4. 项目规则参数接口

### 4.1 `POST /api/student/selectAllProject`

请求为表单 `userId=<当前登录用户标识>`。实时返回当前项目（节选）：

```json
{
  "status": "success",
  "data": [{
    "id": "1",
    "projectName": "2026年下半学期（奉贤打卡）",
    "projectStartTime": "2026-10-08",
    "projectEndTime": "2026-12-25",
    "joggingStartTime": "06:00",
    "joggingEndTime": "20:00",
    "clockInScope": 20,
    "completeNumberTimes": 20,
    "triesLimit": 7,
    "manTotalMileage": 2,
    "girlTotalMileage": 2,
    "status": 1,
    "campus": 1
  }]
}
```

- 客户端调用位置：`api/student/selectAllProject` → 历史页 `pages/history/index` 的 `onShow`（原始第 1527 行），仅用于项目筛选与展示。
- `joggingStartTime` / `joggingEndTime` 是学校当前配置的跑步时段。字段值在服务端下发，客户端不据其进行本地放行；发请求改这些字段也不会改变服务端配置。

### 4.2 `GET /api/project/selectProjectMessage`

跑步页 `initRun`（原始第 1509 行）以 `userId` 调用。实时返回相同项目配置（同样包含上述 `06:00` / `20:00` 字段）。客户端实际只读取：

- `campus` 决定图标组与打卡逻辑；
- `manTotalMileage` / `girlTotalMileage` 写入 `data.progress`，用作里程目标。

它不靠 `joggingStartTime` / `joggingEndTime` 判断是否开跑。

## 5. 次数统计与历史记录：用于核对，不是入口校验

以下接口均已用当前登录态做只读实测，但静态调用图显示它们不参与首页开跑放行。

### 5.1 `POST /api/student/selectStudentRunningRecord`

请求表单：`userId`、`projectId`（历史页取 `selectAllProject` 返回的首项 `id`）。

```json
{
  "status": "success",
  "data": {
    "runningTotalDegree": 14,
    "runningAccomplishNumber": 14,
    "sumMileage": 31.03
  }
}
```

调用位置：历史页 `pages/history/index`，仅将三个值写到 `runNum` / `wanNum` / `liNum`。它只给累计数，不返回今日是否已跑，也没有被首页调用来做门禁。

### 5.2 `POST /api/student/selectProjectAllRunningRecord`

请求表单：`userId`、`projectId`、`nowPage`、`pageSize`。历史页用 `nowPage: 1, pageSize: 999999` 获取列表并展示。

返回 `data.list`，每条包含：

`recordId`、`projectId`、`startTime`、`endTime`、`totalTime`、`mileage`、`kinestate`、`dateState`、`createDate` 等。当前账号返回 15 条记录；其中 2026-12-20 有一条 19:26:42–19:45:22、3.3 km 的当日记录，更早另有 14 条成功记录，与统计的 `runningAccomplishNumber: 14` 对应（另有一次 0 km 的失败尝试未计入成功数）。

这证明**服务端存有足以按自然日判断是否已成功打卡的记录**，但历史列表本身只读展示，不是放行入口。

## 6. 跑步流程中的其他接口（用于后续维护定位）

| 业务动作 | 方法与路径 | 参数/说明 | 客户端位置 |
| --- | --- | --- | --- |
| 入口资格门禁 | `POST /api/route/selectStudentRunningRecord` | 表单 `userId`；返回 `type`、`resultMsg`、`recordId`（type 8 时） | 首页 `onShow` / `toRun` |
| 正式开跑 | `POST /api/route/insertStartRunning` | 表单 `userId`；成功返回 `status:"success"`、`data.runningRecord`、`data.resultMsg`，失败弹 `data.errMsg` | 跑步页 `startRun` |
| 继续未完成跑步 | `GET /api/route/selectContinueRunningData` | `userId`、`recordId`；返回 `nowtimer`、`nowtime`、`number`、`totalTime`、`mileage` 等 | 跑步页 `initRun`，`runtype == 7` |
| 经过打卡点 | `POST /api/route/selectStudentSignIn` | 表单 `userId`、`recordId`、`posLongitude`、`posLatitude`；返回 `status`、`data.resultMsg`、`data.pathId` | 跑步页 `pauseRun` |
| 提交结束 | `POST /api/route/insertFinishRunning` | JSON `userId`、`runningRecordId`、`mileage`、`speedAllocation`、`totalTime`、`data`（轨迹点）；返回 `status` | 跑步页 `stopRun` |
| 跑步中同步 | `POST /api/route/saveRunningData` | JSON `userId`、`runningRecordId`、`mileage`、`speedAllocation`、`totalTime`、`timeLeft`、`nowtime`、`nowtimer`；每约 5 秒 | 跑步页 `getMaker` |
| 项目规则与目标 | `GET /api/project/selectProjectMessage` | `userId`；返回规则、里程目标、校区等 | 跑步页 `initRun` |
| 历史统计/列表 | `POST /api/student/selectStudentRunningRecord`、`POST /api/student/selectProjectAllRunningRecord` | 见第 5 节 | 历史页 |

上一轮实际成功记录由已运行的桌面助手在 19:45 完成，本次逆向没有重新执行开跑、打卡或提交，也没有修改服务端记录。

## 7. 维护结论与待补一项

- 想观察或兼容「时段限制」：读 `POST /api/route/selectStudentRunningRecord` 的 `type` / `resultMsg`；规则显示读项目配置接口的 `joggingStartTime`、`joggingEndTime`。当前实测拦截值 `type: 5` → `"不在跑步时间内"`。
- 想兼容「每日一次」：入口侧仍然是同一个 `POST /api/route/selectStudentRunningRecord`。统计可用 `api/student/selectStudentRunningRecord`，逐日原始依据可用 `api/student/selectProjectAllRunningRecord` 的 `createDate` / `startTime` / `mileage`。
- **尚未直接取得的值**：在 06:00–20:00 内，用「今天已经成功跑过一次」的账号请求入口门禁时，服务端返回的确切 `type` 与 `resultMsg`。目前只知道它不会返回 7/8 让客户端进入跑步页；具体数值需在允许时段复测，不能根据现有响应臆测。
- 这条规则在服务端根据其自身时间与账号记录判定。只修改小程序页面字段、标签文字、定位回调或客户端系统时钟，不能改变本次实测的服务端 `type: 5` 响应。

## 8. 后续实测：最终提交接口会重复计入（2026-12-20 23:11）

在用户明确要求下，使用当前登录账号和当日已完成记录的 `recordId`，把服务端 `selectRunningPath` 回读的 523 点历史轨迹重新提交到 `POST /api/route/insertFinishRunning` **仅一次**：

- 请求大小 `25,142` 字符，类型为 `application/json;charset=UTF-8`，`mileage: 3.3`、`speedAllocation: 0`、`totalTime: 19`、`data` 为 523 个 `{latitude, longitude}`。
- HTTP 200，响应 `{"status":"success","data":{"dateState":0,"kinestate":2}}`。
- `runningTotalDegree`：14 → 15；`runningAccomplishNumber`：14 → 15；`sumMileage`：31.03 → 34.33（+3.3）。
- 历史列表仍是 15 行（14 条成功、1 条失败），没有新增第二行；当日原记录的 `endTime` 从 `19:45:22` 变为 `23:11:47`，其余里程、耗时、成功状态未变。

所以本次实测中，最终提交接口没有因「已过 20:00」或「当天已完成一次」而拒绝，而是再次计入完成次数与总里程，同时重写同一条历史记录的结束时间。一次实验只能证明至少可重复计入一次，不能据此断言没有其他频率上限。

### 8.1 服务端保存的轨迹与随机种子路线

- 仓库默认预设（seed `20261201`）：523 点，几何里程约 2.0476 km，最大单步 4.475 m。
- 本次运行目录中的 `routes/shnu_fengxian_2km_gcj02.json` 实际为 seed `18151095` 重新生成的版本：523 点，`appCountedKm` 2.0457，`maxStepMeters` 4.566。
- `GET /api/route/selectRunningPath` 回读的 `tests` 与该 seed `18151095` 文件的全部 523 个 `latitude` / `longitude` **逐点完全相等**，包括起终点。可确认服务端保存的是随机种子生成器实际输出、经 `stopRun` 提交的轨迹，而不是固定的预设路线。
- 回读轨迹按球面距离求和约 2.0454 km，但服务端记录及最终提交中的 `mileage` 为 3.3；该次真实提交被接受并计入。至少说明此路径下服务端没有用「回读轨迹长度必须等于客户端 mileage」否决请求。

提交格式只需把生成路线 `points` 投影为两个字段：

```js
const payload = {
  userId: currentUserId,
  runningRecordId: currentStoredRecordId,
  mileage: 3.3,          // 历史上成功提交使用的值；生成路线本身约 2.046 km
  speedAllocation: 0,
  totalTime: 19,
  data: generated.points.map(p => ({ latitude: p.latitude, longitude: p.longitude }))
};
```

因此，不同 seed 生成的路线在格式上与已确认被保存并计数的真实提交完全一致。是否在第二次提交不同路线后连同服务端保存的路径一并替换、以及超出一次后的频控行为，需要再做单独写入实验确认。

### 8.2 五组新种子的连续提交实测（2026-12-20 23:18）

使用仓库 `route-editor/route-math.js` 的 `generateTrack`，以与桌面端相同的参数（WGS-84 奉贤 103 点骨架、输出 GCJ-02、目标 2.06 km、配速 4'15"/km、间隔 1 s、speedJitterPct 7、lateralJitterMeters 0.9、maxStepMeters 6.5、humanProfile true）生成并逐组各提交一次：

| 组 | seed | 点数 | 几何总里程 | 模拟有效里程 | 时长 | 最大单步 | 丢点/拒绝步 | 提交后完成数 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 20261221 | 524 | 2.0454 km | 2.0427 km | 523 s | 4.449 m | 0 / 0 | 16 |
| 2 | 20261222 | 521 | 2.0431 km | 2.0412 km | 520 s | 4.485 m | 0 / 0 | 17 |
| 3 | 20261223 | 523 | 2.0456 km | 2.0432 km | 522 s | 4.508 m | 0 / 0 | 18 |
| 4 | 20261224 | 526 | 2.0565 km | 2.0540 km | 525 s | 4.459 m | 0 / 0 | 19 |
| 5 | 20261225 | 526 | 2.0559 km | 2.0536 km | 525 s | 4.448 m | 0 / 0 | 20 |

- 五次均 HTTP 200，响应均为 `{"status":"success","data":{"dateState":0,"kinestate":2}}`。
- 每次请求携带该组生成的全部经纬度和相同成功模板元数据（`mileage: 3.3`、`speedAllocation: 0`、`totalTime: 19`）；每次均使用当前存储的原 `runningRecordId`。
- 提交前：完成数 15、总里程 34.33。最终：`runningTotalDegree: 20`、`runningAccomplishNumber: 20`、`sumMileage: 50.83`，与请求次数一致地净增 5，单次累加 3.3 km；约 8 秒后复查仍稳定。
- 历史列表仍为 15 行，当日单条记录的 `endTime` 最终变为 `23:18:10`，没有新增五行；每次成功是重写该记录并再次累加计数。
- 提交后 `selectRunningPath` 的 `tests` 共 526 点，与第 5 组 seed `20261225` 的全部坐标逐点完全相等；前四组点数不同且不匹配。说明每次提交用新路线覆盖服务端保存的轨迹，最终保留最后一次内容，而不是追加轨迹。
- 本次五连写均被接受，未观察到频率限制；更长时间跨度或其他账号的上限仍未测试。
