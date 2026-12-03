# src/web/：新工作台前端

Vite + React 的单页应用，取代 `src/ui/` 的画板运行时（`docs/refactor/design/frontend-2026-11/README.md`，裁定 1–23）。模块 `Web` 只依赖 Contracts。切换（裁定 22）删了 `src/ui/` 和模块 `Ui`；旧画板地址由 Host 302 到新路由。

入口、路由表、接口层、页面状态小件、搬来的 view-model 和地图的布局函数都在。十页（主对话、任务图、计划、需要你决定、设置、交付、成员、执行链、目标、架构图）都已换成新页，登记在 `pages/rebuilt.ts` 的 `REBUILT_PAGES` 一张表里（路由懒加载）。原来给还没换的页用的 `LegacyPage`（一行字加一个链接到旧画板）已删；旧画板照旧由 Host 发（裁定 21），切换时再删（裁定 22）。

## 目录

| 位置 | 负责什么 |
| --- | --- |
| `index.html` | Vite 入口。`<meta name="platform-token" content="__PLATFORM_TOKEN__">` 由 Host 每次回答时替换（`src/app/server.ts`），Google Fonts 外链同各画板。 |
| `main.tsx` | 浏览器入口：引 `styles/kit.css`；在 React 外面建这个页签唯一的一套接口层（`createBrowserRuntime`），再挂 `App`。 |
| `App.tsx` | 在 `/workbench` 下建浏览器路由，外面包 `ApiProvider`。 |
| `routes.tsx` | 路由表，从 `contracts/host-http.ts` 的 `WORKBENCH_PAGES` 生成（裁定 3 的小写路由名）；`/` 和未知地址转到 `main`，保留查询参数和锚点；每个路由懒加载 `pages/rebuilt.ts` 里的新页（等待时 `PageLoading`）；`appRoutes` 把所有页面放在 `HostGate` 后面。；共用一个包块的路由（主对话、任务图、架构图，决定 121-176）共用一个懒加载组件，换路由时页面不重挂。 |
| `hrefs.ts` | 页面地址（共用组件规格 §0 第 5 条：组件只收 `to`，不自己拼）：`hrefOf(路由, 查询)` 空值不带；`linePageHref('member'|'chain', 目标, 线)` 线的整页地址；`lineQueryOf(地址参数)` 取开着的线的两个值，开关大窗格时带上（lead 12-01）；需要你决定页的地址只在这里读写：`decideAddressOf(地址参数)` 给 `goal`（定读哪个工作区）和筛选（`all=1` 时没有筛选），`decideHrefOf(目标, all)` 拼地址（决定 121-178，3a-2）；`routeOfFrom` 认 `from` 的新旧值；`settingsHrefOf(pathname, 查询)` 左栏“设置”带上这一页的全部查询和 `from`（这一页的路由）；`settingsBackHrefOf` 设置页“返回工作台”回到来的那一页（只认有左栏的页，含主对话旁大窗格的 `tasks`、`architecture`，别的回 main）。放在 `routes.tsx` 旁边而不在里面：路由表以后要引页面，页面的组件又引地址，放一起会成环。 |
| `api/` | 和 Host 打交道的一层：客户端、令牌、变化流、ChangeHub、查询缓存、失效表、hook、失败文字。见 [api/README.md](api/README.md)。 |
| `components/` | 几页共用的组件：页面状态小件（没连上、加载中、读失败、断流横条），页面外框 `AppShell`（主题、宽度、右栏开合存本机），按钮、图标、状态方块、菜单、开关、页签、查找框、整页链接，悬停卡和就地确认卡。见 [components/README.md](components/README.md)。 |
| `view-model/` | 原 `src/ui/adapters/`：把 Host 的回答变成页面要的数据的纯函数。见 [view-model/README.md](view-model/README.md)。 |
| `maps/` | 地图（方格树缩略、大纲、当前工作、右栏缩略图）的布局纯函数：从 view-model 的树算出行、坐标、折叠和连线，各画板原来各抄一份的合成一份。见 [maps/README.md](maps/README.md)。 |
| `styles/` | 共用样式：`kit.css`，和几块画板各抄一份的规则收成的 `shared.css`（要在 `kit.css` 之后引入），见 [styles/README.md](styles/README.md)。 |
| `pages/` | 重建后的页面，每页一个文件夹：`<页>Page.tsx`、`queries.ts`（读）、`actions.ts`（写）、`<页>.css`、只给这页用的子组件；`rebuilt.ts` 是已换成新页的路由表（路由懒加载，路由测试和 e2e 冒烟按它排除）。见 [pages/README.md](pages/README.md)。 |

## 数据怎么流

1. Host 发 `/workbench/<页>` 时回同一个 `index.html`，令牌写在 meta 里。`main.tsx` 读出令牌，建一套接口层：`HostClient`（带令牌发请求）、`QueryClient`（缓存读来的数据）、`ChangeHub`（管变化流）。这套东西在 React 外面，只建一次，所以 React 开发模式下组件挂两次也不会开两条流。
2. 所有页面在 `HostGate` 后面：没有令牌就整个显示“没有连上 Host”，什么也不读；有令牌先读 `bootstrap`（读的时候显示“正在读取…”，失败显示失败的字和“重试”），读到以后用它的 `changesHead` 开变化流。
3. 页面用 `api/hooks.ts` 的 hook 读：每次读是一个带键的查询，键里有项目和路由（`api/query-keys.ts`）。读到的原样回答交给 `view-model/` 的纯函数变成页面数据，再画出来。
4. 变化流只带“哪个项目、哪几类东西变了”（kinds）。`ChangeHub` 按项目和 kinds 查 `api/invalidation.ts` 的表，只让相关的查询重读；拿不准的算全部。连上、重连、`reset`、令牌变了都全部重读。消息正文、材料、已结束 Run 的步骤读到以后不再重读。
5. 写用写 hook（`useGraphWrite`、`usePlainWrite`、`useSettingsWrite`；成功要自己判的用 `useCheckedWrite`）。写成功后把那个项目的读全部重读一遍（设置写的回答带快照时直接放进缓存，不另读）；变化流随后也会来通知，串行环会合并。
6. 断流时中栏顶部的 `ConnectionNote` 显示“连接断开，正在重连。”，2 秒后重连；被 Host 以“页面太多”拒绝时显示那句话，并每 15 秒全部重读一次；页签藏到后台就关流，回到前台重连并全读。重读失败时数据照旧显示，横条写失败的字，2 秒后再读。

## 规矩

- **只有 `api/` 碰 `fetch` 和变化流**（实际只在 `api/client.ts`、`api/change-stream.ts` 两个文件里）。页面和组件经 hook 读写。
- 相对 import 一律带 `.js` 后缀（`.tsx` 也写 `.js`）；不用 `@/` 之类的路径别名。
- 浏览器包里不许有 `node:` 内置模块：`vite.config.ts` 的 `no-node-builtins` 插件让构建直接失败。contracts 里经 `fingerprint.ts` 带 `node:crypto` 的文件不能取值 import（类型 import 可以）。
- **示例数据不进新页**（裁定 5）；只在示例里有的“还没接通”的控件不画（裁定 9）。
- 失败给人看的字只从 `api/error-text.ts` 取（从 `boot.ts` 原样搬来，裁定 8），不在页面里另写一份。
- 样式：`kit.css` 照用、类名不改；几页共用的板内规则在 `styles/shared.css`，页面 CSS 不再抄；每页的 CSS 选择器前缀包成 `:where([data-page="<路由名>"])`（不抬高优先级，kit 的焦点框照旧生效）；`body` 的 `margin: 0` 和底色只在 `shared.css` 写一条；共用组件的样式放组件文件夹里；不用 CSS-in-JS（裁定 14）。
- 本机偏好（主题、宽度、字号等）存 localStorage，读写包 try/catch（裁定 15）。
- 尺寸跟着字号走（决定 121-176）：CSS 写 rem（1rem = 16px 在默认字号 13 时，见 `styles/README.md`）；JS 的布局按 13px 设计稿的 px 算，写进 style 时乘 `useUiScale()`，量页面时除以它（`components/AppShell/scale.ts`）。不用整页 `zoom`。

## 怎么加一页

1. 建 `pages/<页>/`，写 `<页>Page.tsx`，根元素带 `data-page="<路由名>"`（小写路由名，如 `main`、`tasks`；有外框的页给 `AppShell` 传 `page`）。
2. 读放 `queries.ts`：一个接口一个 `useCoreQuery`（推荐），或者把 `boot.ts` 里那页的读取器搬成 `usePageQuery` 的读函数。用 `view-model/` 的函数把回答变成页面数据。
3. 写放 `actions.ts`，用写 hook；失败的字用 `api/error-text.ts` 里对应的函数。
4. 每页都画四种状态：加载中（`PageLoading`）、整页读失败（`PageReadError`，带重试）、空、中栏顶部的 `ConnectionNote`（裁定 10）。
5. 在 `pages/rebuilt.ts` 的 `REBUILT_PAGES` 里加这页一行（懒加载，页面自己一个包块；表的类型要求 `WORKBENCH_PAGES` 的每个路由都有一行），再写这页自己的真 Host 冒烟 `tests/e2e/<页>.e2e.test.ts`。
6. 写测试（下一节），再用仓库外的对比工具把旧页和新页在同一个场景下各拍一张，交 lead 看。

## 怎么写测试

- 位置：`tests/web/`。`*.test.tsx` 在 jsdom 里跑（像浏览器），`*.test.ts` 在 node 里跑（纯函数、接口层）。`npm run test:web` 跑这个目录。
- 页面测试用 `tests/web/helpers/render.tsx` 的 `renderRoute(地址, runtime)`：真的路由表、真的 `HostGate`、真的接口层。`runtime` 来自 `tests/web/helpers/scene-host.ts` 的 `sceneHost(场景)`：场景就是 `tests/web/scenes/*.scene.mjs`（旧画板截图用的同一批，切换时从 `tests/ui/scenes/` 挪来），按路由答；它还记下每次写发了什么（`calls`），变化流由测试手动推（`host.stream.emit(...)`、`end()`、`refuseNext(429)`）。
- 按用户能看到的东西断言：按文字、按钮名、链接去找（Testing Library 的 `getByRole`、`findByText`），点用 `user.click`。不读数据库，期望值照旧测试和裁定原文抄。
- 要真 Host 时用 `tests/web/helpers/real-host.ts` 的 `openRealHost()`（复用现有的 E3N 世界夹具）；设置路由要 `openSettingsHost()`（S6A Host 世界）。
- 真浏览器冒烟在 `tests/e2e/`：先 `npm run build`，再 `npm run test:e2e`（真 Host + Chromium）。

## 构建和类型检查

- 构建：`vite build` 输出到 `dist/app/public/workbench/`（`index.html`、`assets/`、`.vite/manifest.json`），目录里只有这些。Host 只发 manifest 列出的 `assets/` 文件。
- 类型检查：`tsconfig.web.json`（只管 `src/web`）和 `tsconfig.web-test.json`（加 `tests/web`、`tests/e2e`）。两份都带 node 类型：view-model 经类型 import 碰到的 contracts 文件用了 `Buffer`、`node:crypto`，不带 node 类型过不了；浏览器包里不许有 `node:` 由上面的构建插件守。
