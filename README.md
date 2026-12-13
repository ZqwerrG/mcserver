# WebMC 服务器

WebMC 的游戏世界运行在浏览器中。Node.js 提供账户与站点 API、WebRTC 信令中继和 WebDAV 连接。Go 程序按需处理云存档的流式传输、长度检查与 SHA-256 校验。前端用 TypeScript 编写，管理后台使用 Vue 3 和 Naive UI。

默认使用本地 SQLite 文件，无需启动 PostgreSQL 或其他数据库服务。MySQL、MariaDB 和 PostgreSQL 可通过 DATABASE_URL 作为可选外部数据库使用。

## 本地运行

源码构建需要 Node.js 24.15 或更高版本、npm 和 Go 1.26 或更高版本。使用已构建的 Docker 镜像时，宿主机无需安装这些工具。

    cd services/webmc-api
    npm ci
    npm --prefix web ci
    npm run build
    npm start

打开 http://localhost:8080/ 进行首次设置。管理员登录后可以从导航栏进入 /admin。后台默认使用简体中文，可选择 English。语言选择会保存在当前浏览器中。

构建命令会生成 bin/save-stream（Windows 下带 .exe 后缀）和 web/dist/。修改前端后运行 npm run build:web，修改 Go 程序后运行 npm run build:go，然后重启服务。运行 npm test 和 go test ./... 可分别检查 Node.js 服务和 Go 存档程序。

服务默认监听 8080 端口，并自动创建 data/webmc.sqlite。首次启动时，访问 / 会进入初始化向导；主页、登录注册、个人后台、管理后台和 API 文档会在初始化完成后开放。启动日志会输出一次性初始化凭证，请仅由部署管理员读取并在向导中创建首个管理员账户。向导可设置站点名称和是否开放用户注册。公网部署前请配置 HTTPS，并将 PUBLIC_ORIGIN 设置为规范的 HTTPS 地址。只有独立部署的游戏前端需要跨来源访问 API 时才设置 ALLOWED_ORIGINS。配置可选 WebDAV 环境变量后即可启用云存档。

## 数据库配置

| 数据库 | DATABASE_URL |
| --- | --- |
| SQLite（默认） | sqlite:./data/webmc.sqlite |
| MySQL 8.4 或更新版本 | mysql://user:password@host:3306/webmc |
| MariaDB 11.4 或更新版本 | mariadb://user:password@host:3306/webmc |
| PostgreSQL | postgres://user:password@host:5432/webmc |

使用外部数据库前，请先创建空数据库和数据库用户。服务启动时会自动创建并校验数据表。连接地址中的特殊字符需要进行 URL 编码。切换连接地址会使用另一个数据存储，不会自动复制已有数据。

现有 Rust PostgreSQL 数据库可以保留 SQLx 迁移历史、Argon2 密码、会话和存档元数据。SQLite 数据保存在 Docker 的 data 卷中。外部数据库需单独运行。

## 构建与部署

推送相关改动到 main 后，GitHub Actions 会进行 TypeScript 类型检查、Vue 打包和 Go 编译，并运行 Go 测试及 Node.js 的四种数据库测试。全部通过后才会发布 ghcr.io/zqwerrg/mcserver:latest 镜像。

单服务 Docker 部署请参阅[部署说明](deploy/docker/README.md)。首次初始化和管理员接口见[接口说明](docs/first-run-and-admin-api.md)；项目边界与设计约定见[门户实施说明](docs/server-portal-plan.md)。不要将 .env、数据库文件、WebDAV 凭据或镜像仓库令牌提交到 Git。
