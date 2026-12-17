FROM node:24-bookworm-slim AS base
WORKDIR /srv
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json .npmrc ./

FROM base AS build
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY prisma7.config.ts tsconfig*.json ./
COPY prisma ./prisma
RUN npm run db:generate
COPY src ./src
RUN npm run build

FROM base AS runtime
ENV NODE_ENV=production HOST=0.0.0.0
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --from=build /srv/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=4s --start-period=10s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/live').then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})"]
CMD ["node","dist/src/server.js"]
