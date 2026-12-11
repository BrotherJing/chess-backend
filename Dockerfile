FROM node:24-alpine AS build
WORKDIR /app
RUN npm config set registry https://mirrors.cloud.tencent.com/npm/
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine
WORKDIR /app
RUN apk add --no-cache ca-certificates \
    && npm config set registry https://mirrors.cloud.tencent.com/npm/
ENV NODE_ENV=production \
    M3_HOST=0.0.0.0 \
    M3_PORT=80
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/.build ./.build
EXPOSE 80
CMD ["node", ".build/main.js"]
