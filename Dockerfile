FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/* \
 && mkdir /vault && chown node:node /vault
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY assets/logo.png ./assets/logo.png
COPY scripts/container-start.sh ./scripts/
USER node
WORKDIR /vault
ENTRYPOINT ["sh","/app/scripts/container-start.sh"]
CMD ["serve","--port","4888"]
