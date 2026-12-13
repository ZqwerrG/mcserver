# WebMC 和 PostgreSQL 17 部署指南

适用于 2 核、2 GiB 的 Linux amd64 服务器。需要 Docker Engine 和支持 `configs.content` 的 Docker Compose 插件（2.23.1 或更高版本）。`compose.yml` 已包含数据库初始化脚本。

| 服务 | CPU 上限 | 内存上限 |
| --- | ---: | ---: |
| WebMC | 1 核 | 768 MiB |
| PostgreSQL | 0.75 核 | 768 MiB |
| 合计 | 1.75 核 | 1536 MiB |

按上述上限，系统、Docker 和代理还有 0.25 核和 512 MiB 的余量。数据库仅在容器网络内开放，数据保存在 `pgdata` 命名卷中。应用通过普通数据库角色 `webmc` 建表和迁移。

## 首次启动

把本目录的 `compose.yml` 放到服务器独立目录，如 `/opt/webmc/postgres`，在该目录执行以下命令。若已有应用占用 18080 端口，请在 `.env` 另设 `APP_PORT`。已有 SQLite 账号、站点设置和存档元数据不会自动复制到新库，切换前请备份。

```sh
# 仅首次生成，已有 .env 时拒绝覆盖。把示例域名换成自己的域名。
(
  set -euC
  umask 077
  admin_pw=$(openssl rand -hex 32)
  app_pw=$(openssl rand -hex 32)
  printf 'POSTGRES_PASSWORD=%s\nWEBMC_DB_PASSWORD=%s\nPUBLIC_ORIGIN=%s\n' \
    "$admin_pw" "$app_pw" 'https://mc.example.com' > .env
)
```

也可以复制 `.env.example` 并手工填写。两个密码分别执行一次 `openssl rand -hex 32` 生成，保留 `.env` 并限制为仅管理员可读。数据库初始化只在数据卷为空时运行，修改 `.env` 不会重置已有角色密码。

配置同机 HTTPS 反向代理，将整个站点转发到 `http://127.0.0.1:18080`，保留 Host 并支持 WebSocket 升级。`PUBLIC_ORIGIN` 填写浏览器访问的 HTTPS 来源，不带路径和末尾斜杠。若暂时没有域名，将其留空，在自己电脑上用 `ssh -L 18080:127.0.0.1:18080 用户名@服务器地址` 建立隧道，再访问 `http://localhost:18080/`。

```sh
docker compose config -q && docker compose up -d
docker compose ps
docker compose logs --tail=100 api
```

打开站点 `/`，使用 API 最新启动日志中 `One-time setup token` 后的凭证创建首个管理员。初始化之前重启应用会更新凭证。请勿公开日志。完成后可在 `/admin` 进入后台。

## 备份和更新

在部署目录执行以下命令，将转储保存在容器之外。请另行保存异机副本并验证备份可恢复。启用 WebDAV 时需要另行备份远端存档文件。

```sh
umask 077
mkdir -p backups
docker compose exec -T postgres pg_dump -U postgres -d webmc -Fc > "backups/webmc-$(date +%F-%H%M%S).dump"
```

更新应用前先备份。将 `.env` 的 `WEBMC_IMAGE` 指向要使用的新标签，再执行 `docker compose pull api && docker compose up -d api`。要停止服务并保留数据卷，可执行 `docker compose down`。不要加 `-v`，该选项会删除数据库卷。
