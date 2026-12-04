# 电路中间表示（IR）格式说明

`lceda-agent` 使用纯 JSON 格式的电路中间表示（IR）作为「AI 决策」与「确定性编译器」之间的契约。

## 1. 顶层结构

```json
{
  "name": "t0-divider",
  "board": {
    "widthMm": 50,
    "heightMm": 40,
    "layers": 2
  },
  "components": [
    { "ref": "R1", "lcsc": "C21190", "group": "divider" },
    { "ref": "R2", "lcsc": "C25804", "group": "divider" },
    { "ref": "C1", "lcsc": "C14663", "group": "filter" }
  ],
  "nets": [
    { "name": "VCC", "pins": ["R1.2"] },
    { "name": "VOUT", "pins": ["R1.1", "R2.2", "C1.1"] },
    { "name": "GND", "pins": ["R2.1", "C1.2"] }
  ],
  "noConnect": [],
  "locked": {}
}
```

## 2. 字段定义

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `name` | 是 | `string` | 工程/案例名称（非空） |
| `board` | 是 | `object` | 板框尺寸与层数：`widthMm`（>0）、`heightMm`（>0）、`layers`（可选，默认 `2`） |
| `components` | 是 | `array` | 器件列表，至少 1 颗 |
| `components[].ref` | 是 | `string` | 器件位号，全表唯一（如 `R1`、`U1`、`C1`） |
| `components[].lcsc` | 是 | `string` | 立创商城编号，格式为 `C` + 数字（如 `C21190`） |
| `components[].group` | 否 | `string` | 功能分组名，用于原理图分块放件和 PCB 分组布局，默认 `"default"` |
| `components[].value` | 否 | `string` | 可读标称值说明（不覆盖库器件属性） |
| `components[].note` | 否 | `string` | 备注说明 |
| `nets` | 是 | `array` | 网络列表 |
| `nets[].name` | 是 | `string` | 网络名，全表唯一；电源/地网络（如 `VCC`、`5V`、`3V3`、`GND`）会优先使用 `addNetFlag` |
| `nets[].pins` | 是 | `string[]` | 引脚列表，统一采用 `"位号.引脚号"` 格式（如 `"U1.8"`、`"R1.1"`） |
| `noConnect` | 否 | `string[]` | 显式声明悬空的引脚（`"位号.引脚号"`）；编译阶段也会自动给所有未连线的引脚设置 `No-Connect` |
| `locked` | 否 | `object` | 增量改版时的锁定约束（如锁定板框尺寸、器件位置），W1 阶段保留透传 |

## 3. 两阶段校验

1. **静态校验（`packages/core/ir.js` → `validateIr`）**：
   - `ref` 位号唯一、`lcsc` 符合 `C\d+`
   - `nets[].name` 唯一
   - 每个 `pins` 项符合 `"位号.引脚号"` 且引用的位号存在于 `components`
   - 同一引脚不能同时出现在两个网络中，也不能同时出现在 `nets` 和 `noConnect` 中
2. **几何回读校验（`packages/core/compiler-sch.js`）**：
   - 放件后调用 `sch_SourcePin.getGeometry` 获取真实引脚列表，校验 IR 中引用的每一个引脚号在该器件上真实存在；若不存在，立即报错并列出该器件实际拥有的引脚号。
