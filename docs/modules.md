# 已验证模块库说明（`packages/modules/`）

本目录提供纯 Node CommonJS、零依赖的硬件功能模块库及方案校验/展开引擎（`listModules` / `validatePlan` / `expandPlan`），接口严格遵循 `docs/contracts-w2.md` 第 1 节。

所有器件的立创编号（LCSC）及关键器件引脚号均已通过本机 `JLCEDA Pro 4.1.123` 的 `lib_Device.getByLcscIds` 与原理图实放 `getAllPinsByPrimitiveId` 实测确认。

---

## 1. 模块清单

| 模块 ID | 名称 | 端口（kind / 电压） | 可配参数 | 电路出处与待确认项 |
|---|---|---|---|---|
| `usb_c_power_in` | USB-C 5V 供电输入 | `VBUS` (`power_out`, 5V)、`GND` (`ground`) | 无 | USB Type-C R2.0 4.5.1.2（CC1/CC2 各 5.1kΩ 下拉）与立创开源平台通用 6P Type-C 供电电路；外壳槽孔 `7(EH)` 设 `noConnect` 避免自动布线器往槽孔打过孔触发 Hole-to-Hole DRC。 |
| `li_charger_tp4056` | TP4056 单节锂电充电 | `VIN` (`power_in`, 5V)、`BAT` (`power_out`, 3.7V / 3.0~4.2V)、`GND` (`ground`) | `chargeCurrentMa` (100~1000, 默认 580)、`withLed` (bool, 默认 true) | 南京拓微 TP4056 数据手册典型应用（`I_BAT = 1200 / R_PROG`）；TEMP 脚接 GND 禁能 NTC，散热焊盘 EP(9) 接 GND。 |
| `battery_connector` | PH2.0 2P 锂电池座 | `BAT` (`power_io`, 3.7V / 3.0~4.2V)、`GND` (`ground`) | 无 | JST PH 系列标准 2P 电池座；**待确认**：市面 PH2.0 成品锂电池存在两种红黑线序，打样前需按实物核对 `1=BAT / 2=GND`。 |
| `power_switch` | 电源拨动开关（可选） | `IN` (`power_in`, 3.0~5.5V)、`OUT` (`power_out`, 3.0~5.5V) | 无 | 韩国韩荣 `K3-1296S-E1` 规格书；**待确认**：额定 300mA/4V 仅适合小电流负载，外壳脚 4/5/6/7 设 `noConnect`。实测该开关在 50×40mm `ULTRA_FAST` 自动布线下易出现 `SW1_1/SW1_2` 未连通，故 `cases/t1-breathing.plan.json` 暂未串联开关。 |
| `ne555_astable` | 555 无稳态振荡器 | `VCC` (`power_in`, cmos 1.5~15V / bipolar 4.5~15V)、`OUT` (`signal_out`)、`GND` (`ground`) | `variant` (`cmos`/`bipolar`, 默认 `cmos`)、`freqHz` (0.05~1000, 默认 0.5)、`duty` (0.51~0.95, 默认 0.55) | TI LMC555 数据手册 SNAS558M（1.5~15V，默认用于单节锂电等低压场景）& TI NE555 数据手册 9.2.2 节（4.5~15V，仅用于 ≥4.5V 供电，`validatePlan` 会在 `bipolar` 接 `<4.5V` 电源时报错拦截）。 |
| `led_breathing` | RC 积分呼吸灯驱动 | `IN` (`signal_in`)、`VCC` (`power_in`, 3.0~5.5V)、`GND` (`ground`) | `color` (`red`/`green`, 默认 `red`) | 经典 555 呼吸灯 RC 积分（10kΩ + 47μF，τ≈0.47s）+ NPN（S8050）射极跟随驱动电路。 |
| `ldo_3v3` | 3.3V 低压差稳压器 (ME6211) | `VIN` (`power_in`, 5V / 3.6~6.0V)、`VOUT` (`power_out`, 3.3V)、`GND` (`ground`) | 无 | 南京微盟 ME6211 系列数据手册典型应用（输入/输出各 1μF 陶瓷电容，CE 接 VIN 常使能，NC 脚 4 设 `noConnect`）。 |
| `mcu_ch32v203` | CH32V203C8T6 最小系统 | `VDD` (`power_in`, 3.3V / 2.5~3.6V)、`GND` (`ground`)、`SWDIO` (`swdio`)、`SWCLK` (`swclk`)、`I2C_SDA` (`i2c_sda`)、`I2C_SCL` (`i2c_scl`)、`GPIO1..N` (`gpio`) | `crystal` (bool, 默认 false)、`gpioCount` (0~8, 默认 4)、`gpioPins` (string, 默认空) | 南京沁恒 WCH CH32V203 数据手册（LQFP48 最小系统：每组 VDD/VDDA 去耦、NRST 10kΩ 上拉 + 100nF、BOOT0 10kΩ 下拉、SWD PA13/PA14、I2C1 PB6/PB7）；**待确认**：外接 8MHz 晶振 `C115962` 负载电容按通用 20pF 配置，默认 `crystal=false` 用内部 HSI。 |
| `sensor_sht40` | SHT40 温湿度传感器 | `VDD` (`power_in`, 3.3V / 1.08~3.6V)、`GND` (`ground`)、`SDA` (`i2c_sda`)、`SCL` (`i2c_scl`) | `pullups` (bool, 默认 true) | Sensirion SHT4x Datasheet Typical Application（I2C 地址 `0x44`，100nF 去耦 + 可选 SDA/SCL 4.7kΩ 上拉；同一总线仅需一组上拉，`validatePlan` 对重复上拉给警告）。 |
| `swd_header` | SWD 4P 调试排针 | `3V3` (`power_in`, 3.3V / 1.8~5.0V)、`SWDIO` (`swdio`)、`SWCLK` (`swclk`)、`GND` (`ground`) | 无 | 通用 4 线 SWD 调试排针（1=3V3, 2=SWDIO, 3=SWCLK, 4=GND）。 |

---

## 2. 本机客户端实测确认的立创料号表

以下料号均通过本机 `JLCEDA Pro 4.1.123` 调用 `eda.lib_Device.getByLcscIds` 实测返回：

| LCSC 编号 | 搜到的器件名 | 封装 | 品牌 | 用途与选择理由 |
|---|---|---|---|---|
| `C456012` | `TYPE-C 6P` | SMD | SHOU HAN(首韩) | 仅供电 6P USB-C 母座（实测引脚：`A9/B9=VBUS, A12/B12=GND, A5=CC1, B5=CC2, 7=EH`），引脚简洁易布线 |
| `C23186` | `0603WAF5101T5E` | 0603 | UNI-ROYAL(厚声) | 5.1kΩ ±1% 电阻，USB-C CC1/CC2 下拉 |
| `C16581` | `TP4056-42-ESOP8` | ESOP-8 | TOPPOWER(南京拓微) | 经典 1A 单节锂电线性充电 IC（实测引脚：1=TEMP, 2=PROG, 3=GND, 4=VCC, 5=BAT, 6=STDBY#, 7=CHRG#, 8=CE, 9=EP） |
| `C131337` | `B2B-PH-K-S(LF)(SN)` | 插件,P=2mm | JST | 常见 2.0mm 间距 PH2.0 2P 锂电池座 |
| `C128955` | `K3-1296S-E1` | SMD,6.6x2.7mm | 韩国韩荣 | 贴片单刀双掷拨动开关（300mA/4V），用于可选 `power_switch` 模块 |
| `C90760` | `LMC555CMX/NOPB` | SOIC-8 | TI(德州仪器) | 低压 CMOS 555 定时器（1.5V~15V，静态电流 50μA），`ne555_astable` 默认 `variant="cmos"` 选型，解决单节锂电（3.0~4.2V）直供起振问题 |
| `C46749` | `NE555P` | DIP-8 | TI | 双极型 555 定时器（4.5V~15V），仅用于 `ne555_astable` 的 `variant="bipolar"`（≥4.5V 供电场景） |
| `C2146` | `S8050 J3Y(RANGE:200-350)` | SOT-23 | CJ(江苏长电/长晶) | 常用 NPN 三极管（500mA/25V，实测引脚：1=B, 2=E, 3=C），用于呼吸灯射极跟随驱动 |
| `C2286` | `KT-0603R` | 0603 | KENTO | 0603 红色 LED（实测引脚：1=A 阳极, 2=K 阴极），用于充电指示与红色呼吸灯 |
| `C72043` | `19-217/GHC-YR1S2/3T` | 0603 | EVERLIGHT(亿光) | 0603 翠绿色 LED（实测引脚：2=A 阳极, 1=C 阴极），用于充满指示与绿色呼吸灯 |
| `C23138` | `0603WAF3300T5E` | 0603 | UNI-ROYAL(厚声) | 330Ω ±1% 电阻，呼吸灯 LED 限流 |
| `C21190` | `0603WAF1001T5E` | 0603 | UNI-ROYAL(厚声) | 1kΩ ±1% 电阻，LED 限流 / 555 定时系列 |
| `C22765` | `0603WAF1201T5E` | 0603 | UNI-ROYAL(厚声) | 1.2kΩ ±1% 电阻，TP4056 1000mA PROG 电阻 |
| `C22975` | `0603WAF2001T5E` | 0603 | UNI-ROYAL(厚声) | 2kΩ ±1% 电阻，TP4056 580mA PROG 电阻 / 555 定时系列 |
| `C22978` | `0603WAF3301T5E` | 0603 | UNI-ROYAL(厚声) | 3.3kΩ ±1% 电阻，TP4056 360mA PROG 电阻 / 555 定时系列 |
| `C23162` | `0603WAF4701T5E` | 0603 | UNI-ROYAL(厚声) | 4.7kΩ ±1% 电阻，TP4056 250mA PROG 电阻 / 555 定时系列 |
| `C25804` | `0603WAF1002T5E` | 0603 | UNI-ROYAL(厚声) | 10kΩ ±1% 电阻，RC 积分 / 555 定时 / TP4056 130mA PROG |
| `C31850` | `0603WAF2202T5E` | 0603 | UNI-ROYAL(厚声) | 22kΩ ±1% 电阻，555 定时系列 |
| `C25819` | `0603WAF4702T5E` | 0603 | UNI-ROYAL(厚声) | 47kΩ ±1% 电阻，555 定时系列 |
| `C25803` | `0603WAF1003T5E` | 0603 | UNI-ROYAL(厚声) | 100kΩ ±1% 电阻，555 定时系列 |
| `C23178` | `0603WAF4703T5E` | 0603 | UNI-ROYAL(厚声) | 470kΩ ±1% 电阻，555 定时系列 |
| `C14663` | `CC0603KRX7R9BB104` | 0603 | YAGEO(国巨) | 100nF 50V 电容，555 去耦与 pin5 滤波 |
| `C15849` | `CL10A105KB8NNNC` | 0603 | SAMSUNG(三星) | 1μF 50V 电容，555 定时系列 |
| `C19702` | `CL10A106KP8NNNC` | 0603 | SAMSUNG(三星) | 10μF 10V 电容，TP4056 输入/电池电容与 555 定时系列 |
| `C59461` | `CL10A226MQ8NRNC` | 0603 | SAMSUNG(三星) | 22μF 6.3V 电容，555 定时系列 |
| `C16780` | `CL21A476MQYNNNE` | 0805 | SAMSUNG(三星) | 47μF 6.3V 电容，呼吸灯 RC 积分电容与 555 定时系列 |
| `C82942` | `ME6211C33M5G-N` | SOT-23-5 | MICRONE(南京微盟) | 3.3V / 500mA 低压差 LDO（立创基础库常用，1=VIN, 2=VSS, 3=CE, 4=NC, 5=VOUT） |
| `C3001172` | `CH32V203C8T6` | LQFP-48_L7.0-W7.0-P0.50-LS9.0-BL | WCH(沁恒) | RISC-V 32 位 MCU（1=VBAT, 7=NRST, 8=VSSA, 9=VDDA, 23/35/47=VSS, 24/36/48=VDD, 34=PA13/SWDIO, 37=PA14/SWCLK, 42=PB6/I2C1_SCL, 43=PB7/I2C1_SDA, 44=BOOT0） |
| `C2909890` | `SHT40-AD1B-R2` | DFN-4_L1.5-W1.5-P0.8-TL-EP | Sensirion(瑞士盛思锐) | I2C 数字温湿度传感器（地址 0x44，1=SDA, 2=SCL, 3=VDD, 4=VSS） |
| `C124378` | `B-2100S04P-A110` | 2.54mm 1×4P 直插 | — | 1×4 2.54mm SWD 调试排针（1=3V3, 2=SWDIO, 3=SWCLK, 4=GND） |
| `C115962` | `X50328MSB2GI` | SMD 5032 | — | 8MHz 外部晶振（`mcu_ch32v203` `crystal=true` 可选） |
| `C1648` | `CL10C200JB8NNNC` | 0603 | SAMSUNG(三星) | 20pF 50V 电容，8MHz 晶振负载电容（`crystal=true` 可选） |

---

## 3. 校验与展开规则（`packages/modules/index.js`）

- **`listModules()`**：返回所有模块元数据（不含 `build`），供 AI 需求方案师与选型组装师读取。
- **`validatePlan(plan)`**：
  - 校验 `name`、`board`、实例名唯一性、模块存在性、参数类型/范围/枚举。
  - 校验 `connections` 两端实例与端口存在。
  - 用并查集按合并后的网络检查 `kind` 兼容性（`ground`、`power_*`、`signal_*`/`gpio`、`i2c_sda`、`i2c_scl`、`swdio`、`swclk` 不得跨类混连；`gpio` 可与 `signal_in`/`signal_out`/`gpio` 相连；`signal_out` 不得冲突）、电源电压兼容性（如 `5V VBUS` 直连 `3.7V BAT` 直接报错拦截），以及同一 I2C 总线重复启用多组上拉电阻时给出警告。
- **`expandPlan(plan)`**：
  - 全局唯一位号分配（`R1..Rn`、`C1..Cn`、`U1..Un`、`D1..Dn`、`J1..Jn`、`Q1..Qn`、`SW1..SWn`）。
  - 内部网络自动加实例前缀（如 `usb_CC1`、`t555_DISCH`），端口连接通过并查集合并成统一网络（如 `GND`、`VBUS`、`BAT`）。
  - 输出前强制通过 `packages/core/ir.js` 的 `validateIr` 校验，保证可直接喂给 W1 `runPipeline`。


## W5 补充：电源端口载流估计值与基础库说明

- 电源类模块端口已补充 `currentMa` 估计值，用于 PCB 走线载流（IPC-2221 外层 ΔT=10°C）核算：
  - `usb_c_power_in`：`VBUS` = 500 mA
  - `li_charger_tp4056`：`VIN` / `BAT` 默认 580 mA（若方案配置了 `chargeCurrentMa` 参数则按实际设定值核算）
  - `ldo_3v3`（ME6211C33M5G-N）：`VIN` / `VOUT` = 500 mA
  - `battery_connector`：`BAT` = 500 mA
  - `power_switch`（K3-1296S-E1）：`IN` / `OUT` = 300 mA
- 基础库优先说明：常用阻容（如 0603 1kΩ `C21190`、5.1kΩ `C23186`、10kΩ `C25804`、1μF `C15849` 等）均已优先选用立创基础库（Basic Part）；专用 IC/传感器（如 LMC555 `C90760`、SHT40 `C2909890`）属于扩展库（Extended Part），选型组装师会在必要使用时说明理由。


---

## 4. 声明式模块（W7，`format: "lceda-agent/module@1"`）

除内置 JS 模块外，`packages/modules/` 现已支持声明式 JSON 模块，用于由芯片手册自动生成并经用户批准后入库的自定义模块：

- **目录约定**：
  - `<repo>/modules-user/<id>.json`：已批准（`status: "approved"`）的用户模块，由 `loadModules()` / `listModules()` 自动与内置模块合并加载（`origin: "user"`）。
  - `<repo>/modules-user/drafts/<id>.json`：草稿（`status: "draft"`）或已驳回（`status: "rejected"`）模块，默认不加载，仅在显式传 `{ includeDrafts: true }` 时加载。
  - 模块 `id` 须满足 `/^[a-z][a-z0-9_]*$/`，且不得与内置模块重名。
- **核心接口（`packages/modules/index.js` 导出）**：
  - `safe-expr.js`：`evalSafeExpr(expr, vars)`、`validateSafeExpr(expr, allowedVars)`、`evalCalcMap(calcObj, params)` — 自写词法 + 递归下降求值器，仅允许数字、参数/calc 名、`+ - * / ( )` 与 `Math.min / Math.max / Math.sqrt / Math.round`，禁止 `eval` / `new Function` / 属性访问 / 非白名单调用，并检测循环依赖。
  - `passives.js`：`PASSIVE_TABLE`、`parsePassiveValue(input, kind)`、`pickPassive({ kind, value, package })` — 从基础库被动件表中选出最接近的标准值并返回 `lcsc` 与相对误差 `errorPct`；未收录类型/封装时返回 `{ ok: false, error }`。
  - `json-module.js`：`validateModuleJson(json, { pinTruth, builtinIds })`、`compileJsonModule(json, meta)` — 校验结构、引用、calc 安全性、端口 kind、被动件选料与 `pinTruth` 引脚真值比对；编译后与内置 JS 模块同接口（含 `build(params, alloc)` 与 `pinNames` 供 `getPinFunctionName` 查询）。
  - `user-library.js`：`loadUserModules`、`saveDraft`、`approveDraft`、`rejectDraft`、`removeUserModule`、`listModuleDrafts`、`listUserModules`。

### 基础库被动件表实测确认结果（`packages/modules/passives.js`）

以下 52 个常用被动件（0603 电阻 30 个 + 0603 电容 17 个 + 0805 电容 5 个）均已通过本机 `JLCEDA Pro 4.1.126` 调用 `eda.lib_Device.getByLcscIds` 实测确认为 `JLCPCB Part Class = "Basic Part"`（2026-12-05）：

- **0603 电阻（30 个，UNI-ROYAL 厚声 ±1%）**：
  `0Ω (C21189)`、`10Ω (C22859)`、`22Ω (C23345)`、`33Ω (C23140)`、`47Ω (C23182)`、`100Ω (C22775)`、`150Ω (C22808)`、`220Ω (C22962)`、`330Ω (C23138)`、`470Ω (C23179)`、`1kΩ (C21190)`、`1.2kΩ (C22765)`、`1.5kΩ (C22843)`、`2kΩ (C22975)`、`2.2kΩ (C4190)`、`3.3kΩ (C22978)`、`4.7kΩ (C23162)`、`5.1kΩ (C23186)`、`5.6kΩ (C23189)`、`10kΩ (C25804)`、`15kΩ (C22809)`、`20kΩ (C4184)`、`22kΩ (C31850)`、`47kΩ (C25819)`、`68kΩ (C23231)`、`100kΩ (C25803)`、`300kΩ (C23024)`、`330kΩ (C23137)`、`470kΩ (C23178)`、`1MΩ (C22935)`。
- **0603 电容（17 个，10pF ~ 22μF）**：
  `10pF (C1634)`、`15pF (C1644)`、`20pF (C1648)`、`22pF (C1653)`、`33pF (C1663)`、`47pF (C1671)`、`100pF (C14858)`、`1nF (C1588)`、`10nF (C57112)`、`47nF (C1622)`、`100nF (C14663)`、`470nF (C1623)`、`1μF (C15849)`、`2.2μF (C23630)`、`4.7μF (C19666)`、`10μF (C19702)`、`22μF (C59461)`。
- **0805 电容（5 个，1μF ~ 47μF）**：
  `1μF (C28323)`、`4.7μF (C1779)`、`10μF (C15850)`、`22μF (C45783)`、`47μF (C16780)`。
- **单测示例 LDO**：`AMS1117-3.3 (C6186)`，同批次实测确认为 `Basic Part`（SOT-223）。


---

## 5. 实时被动件选料与两阶段预解析（W8，`packages/modules/resolve-passives.js`）

- **核心接口（`packages/modules/index.js` 导出）**：
  - `resolvePassives({ driver, sessionId, items, cachePath, useCache, maxErrorPct })`：
    1. 静态基础库表（`passives.js`）优先命中；
    2. 次查本地缓存 `cache/passives.json`（键格式 `kind|value|package`）；
    3. 若有活动 EDA 会话，调用 `lib_Device.batchSearchDevices`（异常时自动降级 `lib_Device.search` 并内置冷启动 `DOCUMENT_NOT_READY` 重试）实时搜索，按「封装匹配 → 值最接近 → Basic Part 优先 → 库存多者优先」排序并写入缓存；
    4. 无会话且静态表/缓存均未命中时返回清晰错误。
  - `prepareModuleParts(plan, { driver, sessionId, ... })`：异步收集 `plan` 中声明式模块的被动件需求并调用 `resolvePassives`，返回 `{ ok, resolvedPassives, items, errors }` 供 `expandPlan(plan, { resolvedPassives })` 同步使用。
  - `prepareModulePartsStandalone({ plan, driver, ... })`：若静态表与本地缓存已全部命中则直接返回（不启动客户端）；否则自动开关一个 `headless: true` 会话完成实时选料并关闭会话，供 `runDesign` 在电路仿真前调用。

### 本机客户端实时选料实测结果（2026-12-05，JLCEDA Pro）

| 测试需求 | 命中方式 | LCSC 编号 | 器件名 | 封装 | 库类别 | 误差 |
|---|---|---|---|---|---|---|
| `0402 10k` 电阻 | `live` | `C2086029` | `RCA040210K0FKEDHP` | `0402` | `Extended Part` | `0%` |
| `0805 22uF` 电容 | `static` | `C45783` | `CL21A226MAQNNNE` | `0805` | `Basic Part` | `0%` |
| `1206 1Ω` 电阻 | `live` → `cache` | `C4356842` | `CPF1206B1R0E` | `1206` | `Extended Part` | `0%` |
| `0603 4.7uH` 电感 | `live` | `C19188762` | `CKCW0603H-4.7uH/K` | `0603` | `Extended Part` | `0%` |
| `SS14` 肖特基二极管 | `live` → `cache` | `C2920036` | `SS14 SMA` | `SMA(DO-214AC)` | `Extended Part` | `0%` |
