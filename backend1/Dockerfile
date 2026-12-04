# Game server for the Cloudflare Container (the SPA is served by the Worker's static assets).
# If REDIS_URL is provided (recommended for multi-instance / managed Redis), connects externally;
# otherwise starts a local Redis 7 daemon inside the container while PostgreSQL `active_games`
# provides durable active-game recovery across container restarts.
FROM node:24-alpine
RUN apk add --no-cache redis
# Node tries each DNS address for only 250ms by default; too short for far-away Postgres hosts
ENV NODE_ENV=production NODE_OPTIONS=--network-family-autoselection-attempt-timeout=1000
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
RUN mkdir -p /app/data && chown -R node:node /app
USER node
EXPOSE 8080
CMD ["sh", "-c", "if [ -z \"$REDIS_URL\" ]; then redis-server --save '' --appendonly no --daemonize yes; fi && exec node src/index.ts"]
