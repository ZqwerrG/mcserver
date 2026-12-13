# 首次初始化与管理后台接口

## 首次初始化

服务迁移数据库后会自动判断初始化状态。未完成初始化时，站点根路径显示引导页，其他页面、账户接口、游戏 API 和 WebSocket 信令会被拦截。健康检查、数据库就绪检查及下列初始化接口仍可访问。

### 查询初始化状态

    GET /api/setup/status

返回 required 布尔值。值为 true 时，必须先完成初始化。

### 完成初始化

    POST /api/setup/complete
    Content-Type: application/json

请求体字段：

- setupToken：服务启动日志中的一次性凭证。
- siteName：站点名称，最多 80 个字符。
- username：首位管理员用户名，3～32 位字母、数字或下划线。
- password：管理员密码，8～128 字节。
- registrationEnabled：是否允许访客注册，布尔值。

成功返回 201，建立网页登录 Cookie 并返回页面 CSRF token。初始化事务会同时创建首位管理员、写入站点设置并使一次性凭证失效。服务在初始化完成前重启时，之前的凭证失效，应从最新启动日志获取新凭证。

## 管理后台

管理后台页面地址为 /admin。界面默认简体中文，可以切换到英文。需要使用管理员账户登录；网页写请求通过 HttpOnly Cookie、同源校验和 X-CSRF-Token 保护。

### 查看设置和账户

    GET /api/admin/overview

返回站点名称、公开注册开关、账户总数和最近 500 个账户的公开信息，不包含密码哈希、会话令牌或初始化凭证。网页可按用户名或账户 ID 搜索这批数据，每页显示 12 条。

### 修改站点设置

    POST /api/admin/settings
    Content-Type: application/json
    X-CSRF-Token: 页面会话接口返回的令牌

请求体示例：

    {
      "siteName": "我的 WebMC 服务器",
      "registrationEnabled": false
    }

### 启用或停用账户

    POST /api/admin/accounts/{id}/status
    Content-Type: application/json
    X-CSRF-Token: 页面会话接口返回的令牌

请求体包含 active 布尔值。停用账户后，该账户的现有登录会话将无法继续使用。后台不允许停用当前管理员，也不能停用最后一名有效管理员。

## 常见错误

- 400：设置内容无效。
- 403：初始化凭证、来源、CSRF token 或管理员权限无效。
- 404：目标账户不存在。
- 409：服务器已完成初始化、用户名冲突，或操作会移除最后一名有效管理员。
- 429：初始化请求频率过高。
- 503：服务器尚未初始化，或数据库服务暂时不可用。
