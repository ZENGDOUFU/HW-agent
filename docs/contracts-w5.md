# W5 接口约定（2026-12-04，总调度定）：工艺偏好、基础库优先、成本估算、DFM

背景：嘉立创下单接口 getPcbOrderUrl / getSmtComponentsOrderUrl / getComponentsOrderUrl 均**无参数**（docs/ref/api/PCB_ManufactureData.json），工艺选项无法预填到下单页；getGerberFile 有 colorSilkscreen 参数（彩色丝印专用文件）。

## 1. 工艺档案（packages/core/process.js）
```js
const { listProcessOptions, normalizeProcess } = require('<coreDir>/packages/core');
listProcessOptions() → [{ key, label, group: 'design'|'order', options: [{ value, label, note? }], default }]
normalizeProcess(input) → { ok, process, warnings }
```
选项（数值以 docs/jlc-process.md 为准，未核实的在 note 里写“待确认”）：
- design 组（影响设计/导出）：layers（2；4 先列出但标“暂不支持自动布线”并禁用）、copperOz（1 / 2）、traceTier（standard 常规 / fine 精细，对应最小线宽线距与过孔）、colorSilkscreen（否 / 是）
- order 组（只在下单页选，程序记录并生成清单）：boardThicknessMm（1.6 默认，0.8/1.0/1.2/2.0）、solderMaskColor（绿/黑/白/蓝/红/黄/紫…）、silkscreenColor（白/黑）、surfaceFinish（有铅喷锡/无铅喷锡/沉金）、quantity（5/10/…）
- `orderChecklist(process)` → [{ label: '阻焊颜色', value: '黑色' }, …]（中文，给界面“下单页请这样选”）

## 2. 工艺如何生效
- 流水线（pipeline/compiler-pcb/export）：按 traceTier、copperOz 设置 PCB 设计规则（线宽线距、过孔）、铺铜间距；colorSilkscreen=true 时 getGerberFile 传 colorSilkscreen:true；验收表增加“工艺匹配（DFM）”：回读 PCB 实际最小线宽/线距/过孔孔径与工艺档案比较（拿不到的写“未获取”）；增加“走线载流”：电源网络走线宽度按 IPC-2221 近似公式与铜厚核算（电流取模块端口给的估计值，没有就跳过并说明）。
- 选型：checks.js 记录每颗料属于“基础库/扩展库/未知”（取 lib_Device 返回的分类字段，实测为准）；报告给出 扩展库种类数 × 换料费（常量写在 process.js，标“待确认，以官网为准”）。选型组装师提示词：同等功能优先基础库，需要扩展库时说明理由。
- 成本估算：报告“工艺与成本”一节：PCB 打样估价区间（按层数/尺寸/数量的粗略规则，标“粗估”）、贴片扩展库换料费、BOM 物料费（能拿到单价就算，拿不到写未获取）。
- runDesign / continueDesign 新参数 `process`（normalizeProcess 后传入流水线，写进报告与结果 result.process、result.cost、result.orderChecklist）。

## 3. AI家庭
- `hwlab:listProcessOptions()` → 核心库 listProcessOptions + 上次保存的 general.hwlab.process
- `hwlab:saveProcess(process)` → normalizeProcess 后保存
- startDesign / continueDesign 带上当前 process
- preload：listProcessOptions、saveProcess

## 4. 界面
- 左栏“工艺偏好”折叠卡：design 组与 order 组分开显示（标题：“影响设计” / “下单时选择”），下拉即存；4 层等禁用项显示原因。
- 结论区新增“工艺与成本”：基础库/扩展库统计、换料费、粗估费用（醒目标“粗估”）、DFM 与载流检查结果。
- 下单区：“下单页请这样选”清单（来自 result.orderChecklist），一键复制；说明“嘉立创下单接口不支持预填工艺选项，打开下单页后请照此选择”。
