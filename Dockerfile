# 星辰AI云电脑 · 会话保活控制台
# 单阶段构建：纯 JS 依赖（ws），无需编译工具链
FROM node:20-alpine

WORKDIR /app

ENV NODE_ENV=production \
    TZ=Asia/Shanghai

# 先装依赖，利用镜像层缓存
COPY package.json package-lock.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com --no-audit --no-fund \
    && npm cache clean --force

COPY server.js ./
COPY app ./app

RUN mkdir -p /app/data

EXPOSE 8571

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8571/api/status >/dev/null 2>&1 || exit 1

CMD ["node", "server.js"]
