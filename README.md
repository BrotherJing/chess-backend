# chess-backend

情侣棋微信小游戏（M4）的云托管服务端。棋规、契约、棋局权威状态、情侣/好友/成长与内容审核均在此服务；数据存储为 MySQL 5.7。

## 目录

```
.
├── src/
│   ├── main.ts          # 启动、迁移、恢复、监听、优雅退出
│   ├── config.ts        # 环境变量解析
│   ├── database.ts      # MySQL 连接池、建表、事务与命名锁
│   ├── http.ts          # 健康检查与 /v1 路由
│   ├── game-service.ts  # 棋局、邀请、棋钟、收据与身份
│   ├── social.ts        # 情侣、好友、成长、档案
│   ├── match.ts         # 赛前同步与执色状态机
│   ├── clock.ts         # 棋钟计算
│   ├── wechat.ts        # jscode2session 与内容审核
│   ├── input.ts         # 请求校验
│   ├── shared.ts        # 共享逻辑入口
│   └── rules/ contracts/ domain/  # 从主仓库复制的共享包
├── tests/               # MySQL 集成测试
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
| `WECHAT_APP_ID` | 是 | 小程序 AppID，`wx` 加 16 位十六进制 |
| `WECHAT_APP_SECRET` | 是 | 小程序密钥，仅放云托管控制台 |
| `CHESS_PRODUCT` | 否 | `minigame`（默认，M4）或 `miniprogram`（M3 维护） |
| `M3_HOST` | 否 | 监听地址，本地默认 `127.0.0.1`；容器内为 `0.0.0.0` |
| `M3_PORT` | 否 | 监听端口，默认读 `PORT`，再默认 `80` |

## 本地调试

```bash
npm ci
npm run build
MYSQL_ADDRESS=127.0.0.1:3306 MYSQL_USERNAME=root MYSQL_PASSWORD=... \
  WECHAT_APP_ID=wx... WECHAT_APP_SECRET=... M3_PORT=8080 npm start
```

健康检查：

```bash
curl http://127.0.0.1:8080/health   # 进程存活，始终 200
curl http://127.0.0.1:8080/ready    # MySQL 可查询，失败时 503
```

本地服务固定监听 `127.0.0.1`，不要改成对外地址。

## 测试

集成测试需要可写的 MySQL 5.7 实例（会创建并清空 `chess_test_m3` / `chess_test_m4` 库）：

```bash
TEST_MYSQL_HOST=127.0.0.1 TEST_MYSQL_PORT=3306 \
TEST_MYSQL_USERNAME=root TEST_MYSQL_PASSWORD=... npm test
```

测试使用注入时钟与本地假微信身份，不访问真实微信接口。

## 部署

- 代码推送到 `master` 后由云托管自动构建部署。
- `Dockerfile` 使用 Node 24 多阶段构建，容器内监听 `0.0.0.0:80`。
- `container.config.json` 仅用于模板初始部署，后续配置以控制台为准。
- `MYSQL_*` 与微信密钥在云托管控制台环境变量中配置，仓库和镜像内不保存明文。
- 小游戏端通过 `wx.cloud.callContainer` 走内网调用，默认域名仅用于调试与健康检查。

## 脚本

- `npm run build`：编译到 `.build/`
- `npm run typecheck`：仅类型检查
- `npm test`：MySQL 集成测试
- `npm start`：运行编译产物
