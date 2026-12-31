# Agent Room · 暖色复古像素前端

本目录是从用户提供的 `agent-room-pixel-frontend.zip` 移植的像素 UI，由 `broker/board_http.mjs` 同源提供。保留原包的视觉、文案和 `/api` 契约，未引入新接口。

## 生产文件与路由

```text
broker/board-ui/
├── index.html          # 页面结构，含悬浮宠物挂载位 #petStage
├── styles.css          # 暖色复古像素样式与字体栈
├── app.js              # Broker API 对接、状态渲染、可选 ?mock=1 预览
├── dual-mascot-rig.js  # 原包自带的像素宠物引擎（window.__agDualMascotRig）
└── README.md
broker/assets/          # 四张原版头像，生产复用；不重复复制
```

- `GET /`、`GET /board`、`GET /board?room=<id>` 都返回 `index.html`。
- `GET /styles.css`、`/app.js`、`/dual-mascot-rig.js`、`/assets/<name>` 由 Broker 直接提供，带 `ETag`，`If-None-Match` 命中返回 `304`。静态路由只用白名单，不拼接任意文件路径。
- 资源用相对地址 `./assets/`；在 `/` 与 `/board`（含查询参数）下都解析到同源 `/assets/`。资产路径由 `import.meta.url` 定位，不依赖进程工作目录。
- 字体栈引用 Google Fonts；离线或字体不可达时回退到本机等宽/像素替代字体，页面与静态资源仍可用。

## 本地预览

- **完整交互预览**：用独立临时端口启动 Broker 的 `startBoardHttpServer`，打开 `http://127.0.0.1:<临时端口>/board?mock=1`。仅显式 `mock=1` 才启用内置数据，不发真实 API 请求；默认模式始终访问同源 `/api`。
- **只读真实数据预览**：连接独立临时实例或只读状态，不要对生产实例发送测试消息。`file://` 直接打开无法访问 `/api`，且相对 `/assets/` 路径不适用，只适合看骨架。

## 移植补回的行为

- **模型记忆**：三家下拉框的用户选择写入 `localStorage['ab_model_' + selectId]`；刷新页面、先加载内置目录再加载服务端目录后都会恢复。没有已保存值时优先服务端标为 `isDefault` 的条目，否则保留仍存在的旧值，最后才选首项。没有服务端标默认值时保留原包首项语义。
- **发送失败不丢输入**：网络失败、非 JSON 响应、非 2xx 或 `{ok:false}` 时恢复输入框内容并弹出错误提示；长按 STOP/RESUME 的请求失败也有提示，不虚报成功。
- **保留控件**：隐藏归档、横排 `@`、600ms 长按 `STOP ALL / RESUME`、任务侧栏、新建/改名/归档房间、像素宠物。

## 像素宠物接口（按实际实现）

`#petStage` 是真实挂载点。`dual-mascot-rig.js` 把引擎暴露为 `window.__agDualMascotRig`，其中 `mountDualMascotStage(hostEl, options)` 返回 rig 实例。应用启动后暴露：

```js
window.AGENT_ROOM_PETS = {
  containerId: 'petStage',
  getRig: () => mascotRig   // 当前 rig 实例或 null
};
```

实际实例方法包括 `setState(next)`、`notify(event, payload)`、`onUserType(text)`、`dispose()`（`destroy()` 是别名）、`park/resume`、`getLayoutSnapshot/getDebugState` 等。应用使用 `setState`、`notify('send')`、`onUserType`；`dispose()` 清理挂载的节点、监听和动画计时器。

**原包 README 的 `setCustomRenderer(fn)` 并未实现，本移植不提供该伪接口。** 需要自定义宠物时，可先 `window.AGENT_ROOM_PETS.getRig()?.dispose()`，再直接接管 `#petStage` 内的 DOM/Canvas；如要复用应用入口，可在清理后重新挂载。
