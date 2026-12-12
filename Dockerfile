# syntax=docker/dockerfile:1

# 乐团排练谱台 —— 多阶段构建：Node 构建发布版，nginx 托管静态 dist。
# 构建上下文为项目根目录：docker compose up --build
FROM node:22-alpine AS build
WORKDIR /app

# 本任务环境使用 npmmirror；如在其他网络构建，可覆盖：
#   docker build --build-arg NPM_REGISTRY=https://registry.npmjs.org .
ARG NPM_REGISTRY=https://registry.npmmirror.com
ENV npm_config_registry=${NPM_REGISTRY} \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# 先拷依赖清单以利用层缓存。
# vite / @vitejs/plugin-react / react 均在 dependencies 中，
# 因此 --omit=dev 即可完成发布构建，且不会安装 Playwright（验收脚本不进镜像）。
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY . .
RUN npm run build

# —— 静态站点 ——
FROM nginx:1.27-alpine AS serve
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=15s --timeout=5s --retries=5 \
  CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1
CMD ["nginx", "-g", "daemon off;"]
