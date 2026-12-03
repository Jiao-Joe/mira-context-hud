# Mira Context HUD (`mira-context-hud`)

> **Antigravity 全景上下文、Token、双池配额与多账号账本监控插件**  
> An all-in-one real-time telemetry HUD for Google Antigravity (Desktop + `agy` CLI): context window gauge, prompt cache economics, multi-account Ultra/Pro ledger, dual-pool (Gemini / Claude) 5h & Weekly quota tracking, heatmap analytics, macOS menubar widget, floating window, and lightweight composer bottom-bar capsules.

![Context Window Hero (Dark)](./docs/images/01_context_dark.png)

## ✨ 核心特性 / Highlights

- **实时上下文与缓存透视（Context & Speed）**：精准追踪当前会话上下文水位环、构成拆分（系统提示词 / 工具定义 / 规则 / 技能 / 对话）、单轮与会话平均缓存命中率、TTFT 首字延迟与流式生成速度（`tok/s`）。
- **多账号全端合账 + 香槟紫全年热力图（Multi-Account Ledger & Heatmap）**：自动识别并隔离 `Ultra 20x` / `Ultra 5x` / `Pro 1x` 多账号切换，统一汇总 Desktop 与 `agy` CLI 消耗；悬停任意日期即可查看**分账号、分模型、分周池扣血百分比**。
- **双池配额与 API 折算经济学（Dual-Pool Quota & ROI）**：分别监控 **Gemini 池** 与 **非 Gemini（Claude / GPT）池** 的 5 小时滚动限额与 Week 周度总池，自动将实际 Token 吞吐按官方零售 API 价格折算，一眼算清缓存省了多少钱、订阅回本几倍。
- **全套原生交互入口（包含底栏轻胶囊！）**：
  - **右侧辅助栏全景大看板**（支持 跟随宿主 / 浅色高对比 / 深色极光 / OLED 纯黑四主题）；
  - **桌面端底部输入框三颗莫兰迪微胶囊**（上下文水位 / 速率与多账号今日账单 / 双池配额与切号快照，点击弹出独立浮卡，自动适配浅/深双主题）；
  - **macOS 顶部菜单栏常驻 + 独立置顶悬浮小窗 + 独立本地 Web 看板模式**。
- **100% 本地只读零上传**：全部统计均在本地完成，不向任何第三方服务器上报你的会话或隐私数据。

## 📸 实机截图 / Screenshots

| 多账号热力图 & 分模型周扣血 | 双池实时配额 & 订阅折算 | 高对比浅色模式 |
| :---: | :---: | :---: |
| ![Heatmap](./docs/images/02_heatmap_accounts.png) | ![Quota & Cost](./docs/images/03_quota_cost.png) | ![Light Mode](./docs/images/04_light_mode.png) |

## 🚀 快速安装 / Quick Start

### 1. 安装为 Antigravity 本地插件（推荐）

```bash
git clone https://github.com/Jiao-Joe/mira-context-hud.git
cd mira-context-hud
bash scripts/install-local.sh
```

安装完成后重启或重载 Antigravity，即可在右侧辅助栏打开全景看板，或通过 `agy-context` CLI 控制悬浮窗与菜单栏。

### 2. 独立本地 Web 看板模式（零侵入直接体验）

```bash
node sidecars/dashboard/main.mjs --standalone --port 18970 --open
```

### 3. 运行单元测试

```bash
node --test tests/*.test.mjs
```

### 可选：添加自定义外部 Antigravity Profile 目录

支持通过环境变量 `MIRA_HUD_EXTRA_PROFILES="/path/a:/path/b"` 或在 `~/.gemini/antigravity/sidecar_data/mira-context-hud/extra_profiles.json` 中写入路径数组扩展额外 CLI profile 统计。

## 🙏 开源致谢 / Credits & Acknowledgments

本项目站在两位优秀开源作者的肩膀上深度合体与二次重构，特此郑重致谢：

- **[Dong-Kevin/agy-plugins](https://github.com/Dong-Kevin/agy-plugins)**（`context-viewer` v1.9.0，MIT License）—— 提供了极为扎实的上游 Antigravity Sidecar 看板底座与遥测架构；
- **[Lumidarin/agy-capsule](https://github.com/Lumidarin/agy-capsule)**（MIT License）—— 参考借鉴了其优雅的 CDP 桌面端底部输入框微胶囊注入思路。

完整第三方许可与版权声明见 [`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md) 与 [`LICENSE`](./LICENSE)（MIT License）。
