# 烛照AI（ArchAI Expression Engine）中国大陆云中立部署指南

本项目已完成全面**去海外化与云中立改造**，支持：
- **认证**：微信开放平台「网站应用」扫码登录（`AUTH_MODE=wechat` / `AUTH_MODE=hybrid`）+ 本地 `scrypt` 管理员密码兜底，零 Supabase 依赖。
- **数据库**：直连任意标准 **PostgreSQL 14/15/16**（`DATA_BACKEND=postgres`），自带独立建表脚本 `db/postgres/001_standalone_schema.sql`。
- **对象存储**：通用 **S3 兼容协议**（`FILE_STORAGE=s3`），一套代码无缝支持阿里云 OSS、腾讯云 COS、华为云 OBS、七牛云 Kodo、火山引擎 TOS 或自建 MinIO。
- **前端纯国内化**：360° 全景分享二维码已改为纯本地 SVG 生成，不再请求海外 `api.qrserver.com`。

---

## 一、快速选型：任选一家国内云厂商（不锁定厂商）

| 组件 | 推荐规格（起步） | 可选国内厂商 | 对应配置项 |
| --- | --- | --- | --- |
| 应用服务器（Linux） | 4 核 8G（含 Blender 3D 轻量化） | 阿里云 ECS / 腾讯云轻量或 CVM / 华为云 ECS / 火山引擎 | 运行 `docker-compose.cn.yml` |
| 云数据库 | 标准 PostgreSQL 15 / 16（2 核 4G） | 阿里云 RDS PG / 腾讯云 PG / 华为云 RDS PG / 自建 PG | `DATA_BACKEND=postgres` + `DATABASE_URL` |
| 对象存储 + CDN | 标准存储桶（公共读 + HTTPS 域名） | 阿里云 OSS / 腾讯云 COS / 华为云 OBS / 七牛 Kodo / MinIO | `FILE_STORAGE=s3` + `S3_*` |
| 域名与 ICP 备案 | 1 个已备案一级域名 + 免费 HTTPS 证书 | 任意国内注册商（微信开放平台强制要求已备案域名） | `CORS_ORIGIN` / `WECHAT_OPEN_REDIRECT_URI` |

### 常见国内对象存储 S3 参数对照表

| 云厂商 | `S3_ENDPOINT` 示例 | `S3_REGION` 示例 | `S3_FORCE_PATH_STYLE` |
| --- | --- | --- | --- |
| 阿里云 OSS | `https://oss-cn-hangzhou.aliyuncs.com` | `cn-hangzhou` | `false` |
| 腾讯云 COS | `https://cos.ap-shanghai.myqcloud.com` | `ap-shanghai` | `false` |
| 华为云 OBS | `https://obs.cn-east-3.myhuaweicloud.com` | `cn-east-3` | `false` |
| 火山引擎 TOS | `https://tos-s3-cn-beijing.volces.com` | `cn-beijing` | `false` |
| 七牛云 Kodo | `https://s3-cn-east-1.qiniucs.com` | `cn-east-1` | `false` |
| 自建 MinIO | `http://minio:9000` | `us-east-1` | `true` |

> 提示：务必将存储桶对应的访问域名配置到 `S3_PUBLIC_BASE_URL`（例如 `https://assets.your-domain.com`），并在存储桶 CORS 中允许你的主站域名 `GET`/`HEAD` 访问（用于 3D 模型和全景图加载）。

---

## 二、微信开放平台「网站应用」申请与接入清单

1. 注册并认证 **微信开放平台**（`https://open.weixin.qq.com`，需企业主体，认证费 300 元/年）。
2. 在「管理中心 → 网站应用 → 创建网站应用」提交：
   - 网站已通过中国大陆 **ICP 备案**（个人或企业备案号与主体一致）。
   - **授权回调域**填写你的正式域名（不带协议和路径，例如 `archai.your-company.com`）。
3. 审核通过后获取 `AppID` 与 `AppSecret`，填入服务器 `.env`：
   ```env
   AUTH_MODE=hybrid
   WECHAT_OPEN_APP_ID=wx1234567890abcdef
   WECHAT_OPEN_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
   WECHAT_OPEN_REDIRECT_URI=https://archai.your-company.com/app
   ```
4. **微信扫码自动建号与送点逻辑**：
   - 用户首次微信扫码后，系统自动以 `wechat_unionid` / `wechat_openid` 创建 `member` 设计师档案，同步微信昵称与头像，并幂等赠送 `DEFAULT_INITIAL_CREDITS`（默认 100 算力点）。
   - 已有用户再次扫码自动复用原账号，不重复建号也不重复送点。
   - 若审核尚未通过，可先保持 `AUTH_MODE=hybrid` 使用管理员账号密码上线试运行；本地开发可设 `WECHAT_AUTH_MOCK=true` 直接一键模拟微信扫码流程。

---

## 三、初始化云 PostgreSQL 数据库

在你的云 PostgreSQL 控制台或本地 `psql` 客户端执行独立建表脚本（幂等，可重复执行）：

```bash
psql "$DATABASE_URL" -f db/postgres/001_standalone_schema.sql
```

该脚本会自动创建全部 16 张业务表及 4 个原子存储过程：
- `public.adjust_credits_atomic`（防并发超扣与幂等充值/退点）
- `public.claim_generation_job`（分布式 Worker `FOR UPDATE SKIP LOCKED` 认领）
- `public.renew_generation_job_lease`（心跳续租）
- `public.refund_generation_job_once`（失败任务自动幂等退点）

---

## 四、一键启动与初始化管理员

### 方式 1：已购买云 PostgreSQL + 云对象存储（推荐生产）

```bash
cp .env.example .env
# 编辑 .env，填写 DATABASE_URL、S3_*、WECHAT_OPEN_*、JWT_SECRET、APIYI_API_KEY

docker compose -f docker-compose.cn.yml up -d --build

# 初始化首位管理员账号（可在 /admin 管理全部微信用户与算力积分）
docker compose -f docker-compose.cn.yml exec api npm run seed:admin
```

### 方式 2：尚未购买云数据库，单机一键体验（内置 PG 16 + MinIO）

```bash
cp .env.example .env
# 在 .env 中将 DATABASE_URL 指向 postgres://archai:archai_dev_password_change_me@postgres:5432/archai
# 将 FILE_STORAGE=local（或指向 http://minio:9000 且 S3_FORCE_PATH_STYLE=true）

docker compose -f docker-compose.cn.yml --profile local-infra up -d --build
docker compose -f docker-compose.cn.yml exec api npm run seed:admin
```

---

## 五、上线自检

部署完成后访问深度健康检查接口：

```bash
curl http://127.0.0.1/api/health?deep=1
```

确认返回满足：
- `"ok": true`
- `"dataBackend": "postgres"`
- `"fileStorage": "s3"`（或 `"local"`）
- `"authMode": "hybrid"`（或 `"wechat"`）
- `"schema": { "ok": true, "backend": "postgres", "issues": [] }`
