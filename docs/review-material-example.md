# 审查材料示例（基于 runs/20261204115348_design/plan.json 重新展开）

## 用户需求
锂电池供电的 555 呼吸灯板，能 Type-C 充电

## 设计规格（Spec）
{
  "summary": "单节锂电池供电的 555 呼吸灯板，支持 USB Type-C 5V 充电",
  "power": "USB-C 输入 5V，经 TP4056 线性充电管理给单节 3.7V 锂电池（PH2.0 接口）充电。电池输出经拨动开关接到 LMC555 振荡器和 RC 积分呼吸灯驱动电路，工作电压为 3.0~4.2V。",
  "features": [
    "Type-C 5V 充电（CC 下拉 5.1kΩ，兼容 C-C 线）",
    "TP4056 充电，带充电中（红灯）/充满（绿灯）指示",
    "PH2.0 2P 锂电池接口",
    "拨动开关控制主电源",
    "LMC555 低压 CMOS 振荡器，约 0.5Hz",
    "RC 积分加 S8050 射极跟随，LED 渐亮渐暗",
    "紧凑双层板"
  ],
  "constraints": {
    "maxWidthMm": 50,
    "maxHeightMm": 40
  },
  "locked": {}
}

## 模块端口表与模块连接
### 模块端口表
- `usb` (usb_c_power_in): VBUS(power_out, 5V), GND(ground)
- `chg` (li_charger_tp4056): VIN(power_in, 5V), BAT(power_out, 3.7V), GND(ground)
- `bat` (battery_connector): BAT(power_io, 3.7V), GND(ground)
- `sw` (power_switch): IN(power_in, 3~5.5V), OUT(power_out, 3~5.5V)
- `osc` (ne555_astable): VCC(power_in, 1.5~15V), OUT(signal_out), GND(ground)
- `led` (led_breathing): IN(signal_in), VCC(power_in, 3~5.5V), GND(ground)

### 模块级连接（plan.connections）
- `usb.VBUS` → `chg.VIN`
- `usb.GND` → `chg.GND`
- `chg.BAT` → `bat.BAT`
- `chg.GND` → `bat.GND`
- `chg.BAT` → `sw.IN`
- `sw.OUT` → `osc.VCC`
- `sw.OUT` → `led.VCC`
- `osc.OUT` → `led.IN`
- `chg.GND` → `osc.GND`
- `chg.GND` → `led.GND`

## 带引脚功能注释的网表（以实际 IR 为准）
- **usb_CC1**: J1.A5(TYPE-C-6P CC1), R1.1(5.1k)
- **usb_CC2**: J1.B5(TYPE-C-6P CC2), R2.1(5.1k)
- **VBUS**: J1.A9(TYPE-C-6P VBUS), J1.B9(TYPE-C-6P VBUS), U1.4(TP4056 VCC), U1.8(TP4056 CE), C1.1(10uF), R4.1(1k), R5.1(1k)
- **GND**: J1.A12(TYPE-C-6P GND), J1.B12(TYPE-C-6P GND), R1.2(5.1k), R2.2(5.1k), U1.1(TP4056 TEMP), U1.3(TP4056 GND), U1.9(TP4056 EP(GND)), C1.2(10uF), C2.2(10uF), R3.2(3.3k), J2.2(PH2.0-2P GND(-)), U2.1(LMC555 GND), C3.2(10uF), C4.2(100nF), C5.2(100nF), C6.2(47uF), D3.2(LED Red K(阴极))
- **chg_PROG**: U1.2(TP4056 PROG), R3.1(3.3k)
- **chg_CHRG_LED_A**: R4.2(1k), D1.1(LED Red (CHRG) A(阳极))
- **chg_CHRG_N**: D1.2(LED Red (CHRG) K(阴极)), U1.7(TP4056 CHRG#)
- **chg_STDBY_LED_A**: R5.2(1k), D2.2(LED Green (STDBY) A(阳极))
- **chg_STDBY_N**: D2.1(LED Green (STDBY) K(阴极)), U1.6(TP4056 STDBY#)
- **VBAT**: U1.5(TP4056 BAT), C2.1(10uF), J2.1(PH2.0-2P BAT(+)), SW1.2(K3-1296S-E1 COM(公共端))
- **VBAT_SW**: SW1.1(K3-1296S-E1 OUT(触点)), U2.8(LMC555 VCC), U2.4(LMC555 RESET), R6.1(100k), C5.1(100nF), Q1.3(S8050 C(集电极))
- **osc_DISCH**: U2.7(LMC555 DISCH), R6.2(100k), R7.1(100k)
- **osc_TRIG_THRES**: U2.2(LMC555 TRIG), U2.6(LMC555 THRES), R7.2(100k), C3.1(10uF)
- **osc_CONT_V**: U2.5(LMC555 CONT), C4.1(100nF)
- **osc_OUT**: U2.3(LMC555 OUT), R8.1(10k)
- **led_RAMP_B**: R8.2(10k), C6.1(47uF), Q1.1(S8050 B(基极))
- **led_EMITTER**: Q1.2(S8050 E(发射极)), R9.1(330R)
- **led_LED_A**: R9.2(330R), D3.1(LED Red A(阳极))

## 模块方案（Plan JSON）
{
  "name": "t1-li-breathing-light",
  "board": {
    "widthMm": 50,
    "heightMm": 40,
    "layers": 2
  },
  "modules": [
    {
      "inst": "usb",
      "id": "usb_c_power_in",
      "params": {}
    },
    {
      "inst": "chg",
      "id": "li_charger_tp4056",
      "params": {
        "chargeCurrentMa": 360,
        "withLed": true
      }
    },
    {
      "inst": "bat",
      "id": "battery_connector",
      "params": {}
    },
    {
      "inst": "sw",
      "id": "power_switch",
      "params": {}
    },
    {
      "inst": "osc",
      "id": "ne555_astable",
      "params": {
        "variant": "cmos",
        "freqHz": 0.5,
        "duty": 0.55
      }
    },
    {
      "inst": "led",
      "id": "led_breathing",
      "params": {
        "color": "red"
      }
    }
  ],
  "connections": [
    {
      "from": "usb.VBUS",
      "to": "chg.VIN"
    },
    {
      "from": "usb.GND",
      "to": "chg.GND"
    },
    {
      "from": "chg.BAT",
      "to": "bat.BAT"
    },
    {
      "from": "chg.GND",
      "to": "bat.GND"
    },
    {
      "from": "chg.BAT",
      "to": "sw.IN"
    },
    {
      "from": "sw.OUT",
      "to": "osc.VCC"
    },
    {
      "from": "sw.OUT",
      "to": "led.VCC"
    },
    {
      "from": "osc.OUT",
      "to": "led.IN"
    },
    {
      "from": "chg.GND",
      "to": "osc.GND"
    },
    {
      "from": "chg.GND",
      "to": "led.GND"
    }
  ],
  "notes": "模块 ID、参数和端口均与目录定义一致。CMOS 555、0.5Hz 振荡及 0.55 占空比符合需求；LED 模块包含 RC 积分与 S8050 驱动。360mA 充电电流为目录支持的标准挡位；需结合实际电池容量确认其适用性。"
}

## 电路 IR（原始 JSON）
{
  "name": "t1-li-breathing-light",
  "board": {
    "widthMm": 50,
    "heightMm": 40,
    "layers": 2
  },
  "components": [
    {
      "ref": "J1",
      "lcsc": "C456012",
      "group": "usb",
      "value": "TYPE-C-6P"
    },
    {
      "ref": "R1",
      "lcsc": "C23186",
      "group": "usb",
      "value": "5.1k"
    },
    {
      "ref": "R2",
      "lcsc": "C23186",
      "group": "usb",
      "value": "5.1k"
    },
    {
      "ref": "U1",
      "lcsc": "C16581",
      "group": "chg",
      "value": "TP4056"
    },
    {
      "ref": "C1",
      "lcsc": "C19702",
      "group": "chg",
      "value": "10uF"
    },
    {
      "ref": "C2",
      "lcsc": "C19702",
      "group": "chg",
      "value": "10uF"
    },
    {
      "ref": "R3",
      "lcsc": "C22978",
      "group": "chg",
      "value": "3.3k"
    },
    {
      "ref": "R4",
      "lcsc": "C21190",
      "group": "chg",
      "value": "1k"
    },
    {
      "ref": "D1",
      "lcsc": "C2286",
      "group": "chg",
      "value": "LED Red (CHRG)"
    },
    {
      "ref": "R5",
      "lcsc": "C21190",
      "group": "chg",
      "value": "1k"
    },
    {
      "ref": "D2",
      "lcsc": "C72043",
      "group": "chg",
      "value": "LED Green (STDBY)"
    },
    {
      "ref": "J2",
      "lcsc": "C131337",
      "group": "bat",
      "value": "PH2.0-2P"
    },
    {
      "ref": "SW1",
      "lcsc": "C128955",
      "group": "sw",
      "value": "K3-1296S-E1"
    },
    {
      "ref": "U2",
      "lcsc": "C90760",
      "group": "osc",
      "value": "LMC555"
    },
    {
      "ref": "R6",
      "lcsc": "C25803",
      "group": "osc",
      "value": "100k"
    },
    {
      "ref": "R7",
      "lcsc": "C25803",
      "group": "osc",
      "value": "100k"
    },
    {
      "ref": "C3",
      "lcsc": "C19702",
      "group": "osc",
      "value": "10uF"
    },
    {
      "ref": "C4",
      "lcsc": "C14663",
      "group": "osc",
      "value": "100nF"
    },
    {
      "ref": "C5",
      "lcsc": "C14663",
      "group": "osc",
      "value": "100nF"
    },
    {
      "ref": "R8",
      "lcsc": "C25804",
      "group": "led",
      "value": "10k"
    },
    {
      "ref": "C6",
      "lcsc": "C16780",
      "group": "led",
      "value": "47uF"
    },
    {
      "ref": "Q1",
      "lcsc": "C2146",
      "group": "led",
      "value": "S8050"
    },
    {
      "ref": "R9",
      "lcsc": "C23138",
      "group": "led",
      "value": "330R"
    },
    {
      "ref": "D3",
      "lcsc": "C2286",
      "group": "led",
      "value": "LED Red"
    }
  ],
  "nets": [
    {
      "name": "usb_CC1",
      "pins": [
        "J1.A5",
        "R1.1"
      ]
    },
    {
      "name": "usb_CC2",
      "pins": [
        "J1.B5",
        "R2.1"
      ]
    },
    {
      "name": "VBUS",
      "pins": [
        "J1.A9",
        "J1.B9",
        "U1.4",
        "U1.8",
        "C1.1",
        "R4.1",
        "R5.1"
      ]
    },
    {
      "name": "GND",
      "pins": [
        "J1.A12",
        "J1.B12",
        "R1.2",
        "R2.2",
        "U1.1",
        "U1.3",
        "U1.9",
        "C1.2",
        "C2.2",
        "R3.2",
        "J2.2",
        "U2.1",
        "C3.2",
        "C4.2",
        "C5.2",
        "C6.2",
        "D3.2"
      ]
    },
    {
      "name": "chg_PROG",
      "pins": [
        "U1.2",
        "R3.1"
      ]
    },
    {
      "name": "chg_CHRG_LED_A",
      "pins": [
        "R4.2",
        "D1.1"
      ]
    },
    {
      "name": "chg_CHRG_N",
      "pins": [
        "D1.2",
        "U1.7"
      ]
    },
    {
      "name": "chg_STDBY_LED_A",
      "pins": [
        "R5.2",
        "D2.2"
      ]
    },
    {
      "name": "chg_STDBY_N",
      "pins": [
        "D2.1",
        "U1.6"
      ]
    },
    {
      "name": "VBAT",
      "pins": [
        "U1.5",
        "C2.1",
        "J2.1",
        "SW1.2"
      ]
    },
    {
      "name": "VBAT_SW",
      "pins": [
        "SW1.1",
        "U2.8",
        "U2.4",
        "R6.1",
        "C5.1",
        "Q1.3"
      ]
    },
    {
      "name": "osc_DISCH",
      "pins": [
        "U2.7",
        "R6.2",
        "R7.1"
      ]
    },
    {
      "name": "osc_TRIG_THRES",
      "pins": [
        "U2.2",
        "U2.6",
        "R7.2",
        "C3.1"
      ]
    },
    {
      "name": "osc_CONT_V",
      "pins": [
        "U2.5",
        "C4.1"
      ]
    },
    {
      "name": "osc_OUT",
      "pins": [
        "U2.3",
        "R8.1"
      ]
    },
    {
      "name": "led_RAMP_B",
      "pins": [
        "R8.2",
        "C6.1",
        "Q1.1"
      ]
    },
    {
      "name": "led_EMITTER",
      "pins": [
        "Q1.2",
        "R9.1"
      ]
    },
    {
      "name": "led_LED_A",
      "pins": [
        "R9.2",
        "D3.1"
      ]
    }
  ],
  "noConnect": [
    "J1.7",
    "SW1.3",
    "SW1.4",
    "SW1.5",
    "SW1.6",
    "SW1.7"
  ],
  "locked": {}
}

## W1 确定性流水线验收报告
{
  "passed": true,
  "failedStep": null,
  "error": null,
  "acceptance": [
    {
      "item": "工程仅含 1 个原理图",
      "status": "通过",
      "evidence": "schematicCount=1, pcbCount=1, boardCount=1, boardBindingOk=true"
    },
    {
      "item": "原理图 DRC",
      "status": "通过",
      "evidence": "errors=0, warnings=71"
    },
    {
      "item": "网表等价",
      "status": "通过",
      "evidence": "equal=true, missing=0, extra=0, pinDiffs=0"
    },
    {
      "item": "料号检查",
      "status": "通过",
      "evidence": "17 种料号全部存在（库存/贴片字段如未返回已标“未获取”）"
    },
    {
      "item": "PCB DRC",
      "status": "通过",
      "evidence": "components=24/24, route=completed(partial=false), boolPassed=true, violations=0"
    },
    {
      "item": "导出文件齐全且非空",
      "status": "通过",
      "evidence": "Gerber=t1-li-breathing-light_gerber.zip(43789B), BOM=t1-li-breathing-light_bom.csv(2838B), PnP=t1-li-breathing-light_pnp.csv(10464B)"
    }
  ],
  "steps": [
    {
      "name": "IR 校验",
      "status": "通过",
      "durationMs": 0,
      "summary": "24 颗器件, 18 条网络",
      "evidencePath": null
    },
    {
      "name": "创建并打开工程",
      "status": "通过",
      "durationMs": 7360,
      "summary": "v4.1.123.e61f456f, eprj3=w1-t1-li-breathing-light-20261204115430",
      "evidencePath": null
    },
    {
      "name": "原理图编译与 DRC",
      "status": "通过",
      "durationMs": 58098,
      "summary": "原理图数=1, errors=0, warns=71, 网表=25777B",
      "evidencePath": "D:\\0.2claude\\claude-studio\\runs\\20261204115348_design\\pipeline\\netlist-protel2.net"
    },
    {
      "name": "网表比对",
      "status": "通过",
      "durationMs": 1,
      "summary": "完全等价（18 条网络，匿名匹配 14 条）",
      "evidencePath": null
    },
    {
      "name": "料号检查",
      "status": "通过",
      "durationMs": 0,
      "summary": "17 种料号全部存在",
      "evidencePath": null
    },
    {
      "name": "PCB 布局、自动布线与 DRC",
      "status": "通过",
      "durationMs": 22625,
      "summary": "器件=24, 布线=16057ms, DRC违规=0",
      "evidencePath": null
    },
    {
      "name": "导出生产文件",
      "status": "通过",
      "durationMs": 1313,
      "summary": "Gerber=43789B, BOM=2838B, PnP=10464B",
      "evidencePath": "D:\\0.2claude\\claude-studio\\runs\\20261204115348_design\\pipeline\\exports_20261204115430"
    }
  ]
}
