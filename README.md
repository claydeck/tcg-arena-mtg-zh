# TCG Arena MTG 中文卡图替换脚本 (MTGCH)

用于 [TCG Arena](https://tcg-arena.fr/) 的 Tampermonkey / Violentmonkey 油猴脚本，调用 [MTGCH (大学院废墟)](https://mtgch.com/) 公开 v2 API 自动将万智牌卡图替换为简体中文卡图。

## 一键安装

1. 确保浏览器已安装 **Tampermonkey（篡改猴）** 或 **Violentmonkey（暴力猴）** 扩展。
   - Chrome / Edge 若使用新版 Tampermonkey，请在浏览器扩展管理页开启「开发者模式」及用户脚本运行权限。
2. 点击下方链接即可自动弹出安装界面：
   - **[点击安装 tcg-arena-mtg-zh.user.js](https://raw.githubusercontent.com/claydeck/tcg-arena-mtg-zh/main/tcg-arena-mtg-zh.user.js)**
3. 打开或刷新 `https://tcg-arena.fr/`：
   - 首次运行时若提示允许访问 `mtgch.com`，请点击**始终允许**。
   - 页面右下角会出现 **`中`** 悬浮按钮，点击即可展开设置面板。

> **使用提示**：请将 TCG Arena 的游戏语言保持在默认的 **`English`**，因为 MTGCH 的 `scryfall_id` 索引对应英文原版印刷 ID。

## 主要功能

- **自动识别并替换中文卡图**：支持牌桌对战页（`/play`，含手牌、战场、指挥官区、右键放大预览）与构筑页（`/deck`）。
- **双面牌完整支持**：根据原图 URL 自动区分正面（`front`）与背面（`back`）。
- **异画 / 纯英文印刷自动回退**：当牌表中的某个特殊印刷版本没有中文图时，自动查找该牌其他带中文卡图的版本并替换（可在面板中开关）。
- **IndexedDB 本地持久化缓存 + 限流队列**：已加载过的卡牌缓存在浏览器本地（有效卡图缓存 30 天，无中文图记录缓存 3 天），后续对局秒出中文；内置速率控制与 429 自动退避，遵守 MTGCH 120 次/分钟限制。
- **按住 `Alt` 临时预览英文原图**：对战时随时核对英文原版规则文本，松开即恢复中文。
- **完全本地替换**：仅修改本地页面 `<img>` 显示，不影响联机对战同步。

## 致谢与协议

- 中文卡图与数据接口由 [MTGCH（大学院废墟）](https://mtgch.com/api/v2/docs) 提供。
- 本项目基于 [MIT License](./LICENSE) 开源。
