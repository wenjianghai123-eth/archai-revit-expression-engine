# ============================================================================
# ArchAI Expression Engine / 烛照AI — 国内生产容器镜像
# 包含 Node.js 20 + 前端静态构建 + Express API/Worker + Blender（3D 模型轻量化）
# ============================================================================

FROM node:20-bookworm-slim AS builder

ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG VITE_API_BASE_URL=
ARG VITE_ENABLE_SHOWCASE_DEMO=false

ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}
ENV VITE_ENABLE_SHOWCASE_DEMO=${VITE_ENABLE_SHOWCASE_DEMO}

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --registry=${NPM_REGISTRY}

COPY . .
RUN npm run build

# ----------------------------------------------------------------------------
FROM node:20-bookworm-slim AS runtime

ARG DEBIAN_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG INSTALL_BLENDER=true

WORKDIR /app

# 切换国内 apt 镜像源并按需安装 Blender 与中文字体（用于 3D 模型轻量化转换）
RUN if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
      sed -i "s|deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl fonts-noto-cjk \
    && if [ "${INSTALL_BLENDER}" = "true" ]; then \
         apt-get install -y --no-install-recommends blender libgl1 libxi6 libxrender1 libxxf86vm1 libxfixes3; \
       fi \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV PORT=8787
ENV BLENDER_BIN=blender

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server ./server
COPY --from=builder /app/src ./src
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/db ./db
COPY --from=builder /app/tsconfig.json ./tsconfig.json

RUN mkdir -p /app/uploads/models /app/uploads/generated /app/data

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8787/api/health || exit 1

CMD ["npm", "run", "start"]
