# 无名杀联机大厅 · Cloudflare Workers 版

把《无名杀》的联机大厅（原版 `game/server.js`，Node.js + ws，监听 8080）移植到
**Cloudflare Workers + Durable Objects**，协议与原版完全一致，游戏客户端无需修改。

- ✅ **免费**：Cloudflare Workers 免费套餐即可（每天 10 万请求，小型联机完全够用）
- ✅ **免服务器**：不用买 VPS、不用装 Node/Docker，部署后完全免维护
- ✅ **自带 wss 加密**：地址形如 `wss://noname-hall.你的子域.workers.dev`
- ✅ 已通过 13 项协议冒烟测试（建房/进房/转发/踢人/心跳/断线清房）

## 文件

| 文件 | 说明 |
|---|---|
| `worker.js` | 大厅服务端（Worker 入口 + `HallHub` Durable Object 类） |
| `wrangler.toml` | Wrangler 部署配置（含 Durable Object 绑定与迁移） |

## 部署步骤（命令行，推荐）

1. 注册/登录 [Cloudflare](https://dash.cloudflare.com)（免费，不用信用卡）。
2. 电脑上安装 [Node.js](https://nodejs.org)（LTS 版）。
3. 安装 Cloudflare 命令行工具：

   ```bash
   npm install -g wrangler
   ```

4. 登录（会打开浏览器授权）：

   ```bash
   wrangler login
   ```

5. 把本文件夹放到电脑上，进入目录并部署：

   ```bash
   cd noname-hall-worker
   wrangler deploy
   ```

6. 看到 `Deployed noname-hall triggers` 和一个地址，例如：

   ```
   https://noname-hall.你的子域.workers.dev
   ```

7. 游戏客户端"联机地址 / 联机大厅"填（**建议写全协议和端口**）：

   ```
   wss://noname-hall.你的子域.workers.dev:443
   ```

## 部署步骤（网页控制台，不用命令行）

1. dash.cloudflare.com → Workers 和 Pages → 创建 → Worker（名字如 `noname-hall`）。
2. 打开"编辑代码"，把 `worker.js` 全文粘贴进去，点部署。
3. 设置 → 绑定 → 添加"Durabe Object"绑定：变量名 `HUB`，类 `HallHub`（同脚本内），保存后重新部署。

> 两种方式效果相同；命令行方式（wrangler）成功率更高，控制台流程以 Cloudflare 当前界面为准。

## 游戏内配置

- 设置 → 联机：填**联机昵称**、**联机头像**、**联机大厅 = 上面的 wss 地址**。
- 联机模式 → 点"联机大厅"按钮 → 创建房间 / 加入房间。
- 注意：所有玩家**游戏版本要一致**；房间由建房玩家的设备运行游戏逻辑，大厅只做中转。

## 常见问题

- **国内连不上 `*.workers.dev`？**
  Cloudflare 的 workers.dev 域名在国内时有被墙的情况。解决办法：在你的 Cloudflare 账号里
  **绑定自己的域名**（Workers → 设置 → 域名和路由 → 添加自定义域名，免费功能），
  客户端改填 `wss://game.你的域名.com:443`。若完全没有域名又必须纯免费，
  可退而求其次用 Oracle Cloud 永久免费 VM 跑原版 `game/server.js`。
- **为什么地址要写 `:443`？**
  老版客户端在地址没写端口时会自动补 `:8080`，而 Cloudflare 只支持少量端口（443/8443 等），
  写全 `:443` 可避免解析歧义。
- **免费额度够吗？**
  Workers 免费版 10 万请求/天；一次联机约每分钟每人几个请求，几十人小圈子远远用不完。
- **想加"服务器托管房间"（服务器模式）？**
  本移植版保留了 `server` 消息的兼容处理，但该模式需要在常驻浏览器里开 `index.html?server=N`，
  属于进阶玩法，普通"玩家建房"联机不需要。

## 与原版的差异

- 传输层从 Node `ws` 换成 Cloudflare `WebSocketPair`（客户端无感知）。
- 封禁记录为进程内存态（原版也是内存态），重启/实例迁移后清空。
- 原版 `enter` 中一处引用未定义变量的"服务器模式"死代码已省略，行为不变。
