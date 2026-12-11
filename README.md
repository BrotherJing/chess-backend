# chess-backend

情侣棋微信小游戏（M4）的云托管服务端。Phase 1a 仅包含服务骨架与健康检查，棋局、社交等业务接口在 Phase 1b 迁入。

## 目录

```
.
├── src/
│   ├── main.ts       # 启动、监听、优雅退出
│   ├── config.ts     # 环境变量解析
│   ├── database.ts   # MySQL 连接池
│   └── http.ts       # HTTP 路由与 /health、/ready
├── Dockerfile
├── container.config.json
├── tsconfig.json
├── .env.example
└── package.json
```

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `MYSQL_ADDRESS` | 是 | MySQL 地址，格式 `host:port`；多个地址用 `;` 或 `,` 分隔时取第一个 |
| `MYSQL_USERNAME` | 是 | MySQL 用户名 |
| `MYSQL_PASSWORD` | 是 | MySQL 密码，仅放云托管控制台，不写入仓库 |
| `MYSQL_DATABASE` | 否 | 库名，默认 `nodejs_demo` |
| `M3_HOST` | 否 | 监听地址，本地默认 `127.0.0.1`；容器内为 `0.0.0.0` |
| `M3_PORT` | 否 | 监听端口，默认读 `PORT`，再默认 `80` |

## 本地调试

```bash
npm ci
npm run build
MYSQL_ADDRESS=127.0.0.1:3306 MYSQL_USERNAME=root MYSQL_PASSWORD=... \
  M3_PORT=8080 npm start
```

健康检查：

```bash
curl http://127.0.0.1:8080/health   # 进程存活，始终 200
curl http://127.0.0.1:8080/ready    # MySQL 可查询，失败时 503
```

本地服务固定监听 `127.0.0.1`，不要改成对外地址。

## 部署

- 代码推送到 `master` 后由云托管自动构建部署。
- `Dockerfile` 使用 Node 24 多阶段构建，容器内监听 `0.0.0.0:80`。
- `container.config.json` 仅用于模板初始部署，后续配置以控制台为准。
- `MYSQL_*` 与微信密钥在云托管控制台环境变量中配置，仓库和镜像内不保存明文。
- 小游戏端通过 `wx.cloud.callContainer` 走内网调用，默认域名仅用于调试与健康检查。

## 脚本

- `npm run build`：编译到 `.build/`
- `npm run typecheck`：仅类型检查
- `npm start`：运行编译产物
