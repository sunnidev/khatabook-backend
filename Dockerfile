FROM node:24-bookworm-slim AS base
WORKDIR /srv
# Require the Bookworm security revisions in both build and runtime layers.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates zlib1g libzstd1 \
       libc6 libc-bin login passwd libpam-modules libpam-modules-bin libpam-runtime libpam0g \
       bsdutils libblkid1 libmount1 libsmartcols1 libuuid1 mount util-linux util-linux-extra \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libc6)" ge '2.36-9+deb12u15' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' login)" ge '1:4.13.1+dfsg1-0+deb12u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libpam0g)" ge '1.5.2-6+deb12u3' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' util-linux)" ge '2.38.1-5+deb12u4' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' zlib1g)" ge '1:1.2.13.dfsg-1+deb12u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libzstd1)" ge '1.5.4+dfsg2-5+deb12u1' \
    && rm -rf /var/lib/apt/lists/*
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
# The server starts with Node directly. Keep package managers out of its runtime.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm -rf /root/.npm /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=build /srv/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=4s --start-period=10s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/live').then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})"]
CMD ["node","dist/src/server.js"]
