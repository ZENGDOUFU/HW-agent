# packages/datasheet — 芯片手册与引脚真值模块

纯 Node CommonJS、零第三方依赖（HTTP 使用内置 `fetch`，PDF 解压使用内置 `node:zlib`）。

## 导出接口

- `getPartInfo({ driver, sessionId?, lcsc?, query? })`
  - 传入立创编号（如 `C16581`）时调用 `eda.lib_Device.getByLcscIds([lcsc])`，返回归一化结构：
    `{ lcsc, name, manufacturer, datasheetUrl, package, partClass, description, symbolUuid, libraryUuid, footprintUuid, raw }`
  - 传入关键词（如 `TP4056`）时调用 `eda.lib_Device.search`，返回前 5 个候选 `candidates` 及最匹配项详情。
- `searchParts({ driver, sessionId?, query, limit = 5 })`
  - 调用 `eda.lib_Device.search` 返回前 `limit` 个候选（含 `lcsc, name, package, partClass, manufacturer, datasheetUrl, description`），内置冷启动重试（处理“库列表尚未初始化完成”）。
- `getPinTruth({ driver, sessionId?, lcsc })`
  - 优先路径：先查 `lib_Device.getByLcscIds` 取得 `symbolUuid` 与 `libraryUuid`，再直接调用 `eda.lib_Symbol.getGeometry(symbolUuid, libraryUuid)`，无需创建临时工程。
  - 降级路径：若 `lib_Symbol.getGeometry` 不可用或返回空，自动创建临时工程放置器件后用 `eda.sch_SourcePin.getGeometry` 回读，并在 `finally` 中删除临时工程。
  - 返回 `{ lcsc, source, pins: [{ number, name, type?, side? }] }`（引脚按数字优先自然排序）。
- `resolveDatasheetUrl(url, { maxBytes = 30MB, maxRedirects = 5, timeoutMs = 60000, fetchImpl? })`
  - 若目标返回本身已是 PDF（`%PDF-`），直接返回 `{ ok: true, pdfUrl, resolvedFromHtml: false }`。
  - 若目标返回 HTML 页面（如立创商城 `item.szlcsc.com/datasheet/...html`），调用 `extractPdfUrlsFromHtml` 零依赖提取页面内 `iframe`/`embed`/`object`/`a[href]`/JSON 字段中的 `.pdf` 链接（仅接受 `https:`），解析不到时返回 `{ ok: false, error: '立创页面未提供可直接下载的 PDF' }`。
- `extractPdfUrlsFromHtml(html, baseUrl?)`
  - 从 HTML 文本提取候选 `https:` PDF URL（自动处理 `&amp;`、`\/`、`\u002F` 与相对路径，去掉 `#hash`），并单独记录被拒绝的非 `https:` 链接 `rejectedNonHttps`。
- `fetchDatasheet(url, { cacheDir?, lcsc?, maxBytes = 30MB, maxRedirects = 5, timeoutMs = 60000, force = false, fetchImpl? })`
  - 仅允许 `https:` 协议（含重定向目标与 HTML 解析出的 PDF 链接），重定向最多 5 次，超时 60s，大小上限 30MB。
  - 若首次响应为 HTML 落地页，自动解析其中 `https:` PDF 链接并继续下载校验 `%PDF-` 文件头；仍无可用 PDF 时返回 `ok: false` 且不写缓存。
  - 缓存写入 `cache/datasheets/<lcsc>.pdf`，命中有效缓存直接返回 `{ ok: true, path, bytes, cached: true }`。
- `extractPdfText(filePath)`
  - 零依赖 PDF 文本抽取：支持传统 `xref` 表 + `/Prev` 链、PDF 1.5+ 交叉引用流（`/Type /XRef` + PNG Predictor）、对象流（`/Type /ObjStm`）、页面树遍历与 `/Resources` 继承、`FlateDecode`/`ASCIIHexDecode`/`ASCII85Decode`、`ToUnicode` CMap（`bfchar`/`bfrange`）、`WinAnsi`/常见字形名与 `/Differences`、`Tj`/`TJ`/`'`/`"`/`Td`/`TD`/`Tm`/`T*` 及 Form XObject（`Do`）。
  - 按页返回 `{ ok, pages: [{ page, text }], totalChars, warnings }`；扫描件或无法提取有效文本时返回 `ok: false` 并说明原因。
- `findRelevantPages(pages, keywords?, { topN = 6, maxChars = 24000 })`
  - 按中英文芯片手册高频关键词（Pin Description/引脚、Typical Application/典型应用、Absolute Maximum/极限参数、Recommended Operating/推荐工作条件、Electrical Characteristics/电气特性等）打分排序，返回 `{ pages: [{ page, score, hits, text }], totalChars, truncated }`。
- `transcribePages({ pdfPath, pages, rasterizePdf, vision, cacheDir?, signal?, dpi = 150 })`
  - 逐页调用宿主注入的 `rasterizePdf` 与 `vision` 将 PDF 页面渲染并转写为文字（表格转 Markdown 表格、电路图/引脚图给出器件/元件值/连接关系/引脚编号与名称结构化描述、不确定处标“看不清”），返回 `[{ page, text, source: 'vision' }]`（不可枚举属性 `meta` 记录 `visionCalls`/`cacheHits`/`failedPages`）。
  - 按 `pdfPath` 文件内容 SHA-256 前 16 位 + 页码缓存在 `cache/datasheets/<pdfHash>.vision.json`，命中缓存不重复调用；单页失败不影响其他页。
- `findVisionPages(pages, { isScanned = false, totalPages?, totalChars?, maxKeyPages = 6, maxScanPages = 30 })`
  - 文本抽取正常时基于 `findRelevantPages` 定位 Typical Application / 典型应用 / Application Circuit / Pin Configuration / 引脚排列 / Package 关键页（上限 6 页）；文本不足（< 500 字）或扫描件时返回全部页（上限 30 页，超出取前 30 页并附截断说明）。

---

## 真机实测记录（2026-12-05）

### 1. `lib_Device.getByLcscIds` 实测返回字段

对 `C16581`、`C82942`、`C90760` 真机实测，顶层与 `otherProperty` 关键字段如下：

- 顶层字段：`uuid`, `libraryUuid`, `name`, `symbolUuid`, `symbol: { name, uuid, libraryUuid }`, `footprintUuid`, `footprint`, `model3DName`, `model3DUuid`, `imageUuid`, `description`, `otherProperty`
- `otherProperty` 核心字段：
  - `"Supplier Part"` → `lcsc`（如 `"C16581"`）
  - `"Manufacturer"` → `manufacturer`（如 `"TOPPOWER(南京拓微)"`）
  - `"Manufacturer Part"` → 型号（如 `"TP4056-42-ESOP8"`）
  - `"Datasheet"` → `datasheetUrl`
  - `"Supplier Footprint"` → `package`（如 `"ESOP-8"`）
  - `"JLCPCB Part Class"` → `partClass`（如 `"Extended Part"`）
  - `"LCSC Part Name"` → 简短中文名
  - `"Symbol"` / `"Footprint"` / `"Designator"` / `"Add into BOM"` / `"Convert to PCB"`

| 立创编号 | 型号 (`name`) | 厂商 (`manufacturer`) | 封装 (`package`) | 库分类 (`partClass`) | `Datasheet` 字段原值 |
| --- | --- | --- | --- | --- | --- |
| `C16581` | `TP4056-42-ESOP8` | `TOPPOWER(南京拓微)` | `ESOP-8` | `Extended Part` | `https://item.szlcsc.com/datasheet/TP4056-42-ESOP8/17264.html` |
| `C82942` | `ME6211C33M5G-N` | `MICRONE(南京微盟)` | `SOT-23-5` | `Extended Part` | `https://item.szlcsc.com/datasheet/ME6211C33M5G-N/84106.html` |
| `C90760` | `LMC555CMX/NOPB` | `TI(德州仪器)` | `SOIC-8` | `Extended Part` | `https://www.ti.com/cn/lit/gpn/lmc555` |

### 2. `getPinTruth` 实测结果（均走 `lib_Symbol.getGeometry` 直接读取）

- `C16581`（9 引脚）：`1:TEMP, 2:PROG, 3:GND, 4:VCC, 5:BAT, 6:STDBY#, 7:CHRG#, 8:CE, 9:EP`
- `C82942`（5 引脚）：`1:VIN, 2:VSS, 3:CE, 4:NC, 5:VOUT`
- `C90760`（8 引脚）：`1:GND, 2:TRIGER#, 3:OUTPUT, 4:RESET#, 5:CV, 6:TH, 7:DC, 8:V+`

### 3. `fetchDatasheet` 实测结果

1. **立创商城手册链接（C16581）**：`https://item.szlcsc.com/datasheet/TP4056-42-ESOP8/17264.html`
   - 实测返回：`status=200`, `content-type: text/html; charset=utf-8`, `bytes: 22360`（为立创商城 HTML 落地页，非直接 PDF 流）。
   - `fetchDatasheet` 校验 `%PDF-` 文件头后正确返回 `{ ok: false, error: "返回内容不是 PDF 文件（content-type: text/html; charset=utf-8，bytes: 22360）" }`，未污染缓存。
2. **TP4056 公开 PDF 直链**：`https://dlnmh9ip6v2uc.cloudfront.net/datasheets/Prototyping/TP4056.pdf`
   - 实测返回：`ok: true`, `bytes: 60920`, `redirects: 0`, 缓存至 `cache/datasheets/C16581_TP4056.pdf`。
3. **TI 官方手册链接（C90760 LMC555）**：`https://www.ti.com/cn/lit/gpn/lmc555`
   - 实测返回：`ok: true`, `redirects: 1`（重定向至 `https://www.ti.com/cn/lit/ds/symlink/lmc555.pdf?...`）, `bytes: 1847643`, 缓存至 `cache/datasheets/C90760.pdf`。

### 4. `extractPdfText` 与 `findRelevantPages` 实测结果

#### TP4056（3 页，总计 5,276 字，0 警告）
- 第 1 页：1,782 字 — 命中 `TP4056, PROG, BAT, TEMP, Pin`
- 第 2 页：3,015 字 — 命中 `TP4056, PROG, BAT, TEMP, VCC, Pin`（含 `Electrical Characteristics`）
- 第 3 页：479 字 — 命中 `PROG, BAT, TEMP, Pin, Typical Application`
- `findRelevantPages` Top 3：第 1 页（6 分）、第 3 页（5 分）、第 2 页（4 分）。

#### C90760 TI LMC555 中文版（35 页，总计 35,266 字，0 警告，含中文 ToUnicode CMap）
- `findRelevantPages` Top 5：
  1. 第 18 页（29.29 分，3,150 字，命中：引脚、典型应用、电气特性、封装）
  2. 第 3 页（23 分，784 字，命中：引脚功能、引脚、封装）
  3. 第 4 页（21.34 分，1,265 字，命中：引脚、绝对最大、封装）
  4. 第 2 页（18 分，2,615 字，命中：引脚、典型应用、绝对最大、电气特性、封装）
  5. 第 1 页（15.75 分，1,081 字，命中：引脚、封装）

---

## `resolveDatasheetUrl` + `fetchDatasheet` 四料号实测（2026-12-05）

| 立创编号 | 型号 | `lib_Device` 原始 `datasheetUrl` | 解析与下载结果 | 真实 PDF 地址 | 文本抽取结果 |
| --- | --- | --- | --- | --- | --- |
| `C16581` | `TP4056-42-ESOP8` | `https://item.szlcsc.com/datasheet/TP4056-42-ESOP8/17264.html` | **成功**（HTML `iframe#myPdfIframe` 解析，988,443 B） | `https://atta.szlcsc.com/upload/public/pdf/source/20190626/C16581_611BCF5D7CF554EAE465137A8F68DB3E.pdf` | 17 页，21,659 字 |
| `C82942` | `ME6211C33M5G-N` | `https://item.szlcsc.com/datasheet/ME6211C33M5G-N/84106.html` | **成功**（HTML `iframe#myPdfIframe` 解析，916,083 B） | `https://atta.szlcsc.com/upload/public/pdf/source/20260922/E09393D8C99FBF717FF626B0B8E00241.pdf` | 23 页，21,900 字 |
| `C90760` | `LMC555CMX/NOPB` | `https://www.ti.com/cn/lit/gpn/lmc555` | **成功**（1 次 HTTPS 重定向直达，1,847,643 B） | `https://www.ti.com/cn/lit/ds/symlink/lmc555.pdf?...` | 35 页，35,266 字 |
| `C14289` | `HT7533-1_C14289` | `""`（空，立创器件库未提供手册链接） | **无自动链接**（`createModuleFromDatasheet` 返回 `failed` 并提示“请提供手册链接或本地 PDF”） | — | — |
