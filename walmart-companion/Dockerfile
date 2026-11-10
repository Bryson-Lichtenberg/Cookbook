FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY tsconfig.json vite.config.ts index.html ./
COPY shared ./shared
COPY src ./src
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=9926
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit
COPY shared ./shared
COPY server ./server
COPY --from=build /app/dist ./dist
RUN mkdir -p /app/state && chown node:node /app/state
USER node
EXPOSE 9926
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:9926/api/health >/dev/null || exit 1
CMD ["node", "server/index.ts"]
