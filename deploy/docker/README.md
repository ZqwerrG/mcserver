# WebMC 单容器部署说明

要在 2 核、2 GiB 服务器上同时运行 WebMC 和 PostgreSQL 17，请使用[独立的 PostgreSQL 部署方案](postgres/README.md)。

镜像 ghcr.io/zqwerrg/mcserver:latest 包含账户 API、WebRTC 信令和 WebDAV 存档代理。游戏世界运行在浏览器中。

同一镜像内包含 Vue 3 和 Naive UI 管理后台、编译好的 TypeScript 页面脚本以及 Go 存档程序。Node.js 提供静态资源，并在上传和下载时通过标准输入输出与 Go 程序通信。无需新增端口或独立前端服务。

默认 Compose 配置只启动 API，并使用持久化的 data 卷保存 SQLite 数据；不会启动 PostgreSQL、MySQL 或 MariaDB。

## 首次部署

将 compose.yml、compose.linux.yml、webmc.slice、deploy.sh 和 update.sh 复制到 Debian 服务器的同一目录，然后运行：

    sh deploy.sh

脚本会在 /opt/webmc/.env 不存在时创建该文件。服务默认监听 127.0.0.1:18080。请先在现有 Nginx 中配置 HTTPS 和 WebSocket 转发，再将 PUBLIC_ORIGIN 设置为准确的公网 HTTPS 来源，例如 https://your-domain.example。除 localhost 外，网页登录和首次初始化都需要 HTTPS。只有独立部署的游戏前端需要跨来源访问 API 时才设置 ALLOWED_ORIGINS。若启用 TRUST_PROXY_HEADERS，请将反向代理的 IP 或 CIDR 填入 TRUSTED_PROXY_IPS，并让代理覆盖写入 X-Real-IP。

修改 .env 后先应用配置，再查看本次启动的日志并获取一次性初始化凭证。

    cd /opt/webmc
    docker compose --env-file .env -f compose.yml -f compose.linux.yml up -d api
    docker compose --env-file .env -f compose.yml -f compose.linux.yml logs --tail=100 api

日志中的凭证只在当前未初始化实例中有效。若服务在完成设置前重启，请重新查看最新日志并使用新凭证。打开站点根路径 /，输入凭证，创建首个管理员账户并设置站点名称和公开注册选项。初始化完成后，站点才会开放主页、账户和游戏 API。

API 容器限制为 1 个 CPU 和 512 MiB 内存，Node.js 堆上限为 320 MiB。systemd slice 保留 2 个 CPU 和 2 GiB 的上限。

## 可选外部数据库

在 /opt/webmc/.env 中设置一个 DATABASE_URL：

    DATABASE_URL=sqlite:/data/webmc.sqlite
    # DATABASE_URL=mysql://webmc:password@host:3306/webmc
    # DATABASE_URL=mariadb://webmc:password@host:3306/webmc
    # DATABASE_URL=postgres://webmc:password@host:5432/webmc

请先创建空的外部数据库和具备建表权限的数据库用户，并确认容器可以连接该主机。连接凭据中的特殊字符需要进行 URL 编码。数据库迁移会自动运行。切换数据库地址不会迁移或复制原数据库中的数据。

升级已有 Rust 部署时，请将 DATABASE_URL 明确指向原 PostgreSQL 实例，以保留账户和存档。旧部署的 PostgreSQL 容器仍需运行并可连接；当前 Compose 文件不再管理它。更改部署配置前请备份数据库。Node.js 服务支持校验 SQLx 迁移校验和及 Argon2 密码。

## 更新与备份

在已复制部署文件的目录中运行 sh update.sh。SQLite 数据会保留在命名卷中。安全复制 SQLite 数据库前，请先停止 API，备份整个 data 卷及其日志文件，然后再启动服务。外部数据库应使用对应数据库提供的备份工具。

如果 GHCR 镜像仓库为私有仓库，请先运行 docker login ghcr.io 完成认证。不要将仓库令牌保存在本仓库或 .env 文件中。
