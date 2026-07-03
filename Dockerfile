# Two-stage build. Targets arm64 to match the ECS/Fargate runtime.
FROM --platform=linux/arm64 node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

FROM --platform=linux/arm64 node:22-alpine AS runtime
ARG SHA=unknown
ENV COMMIT_HASH=$SHA
# git is required at runtime: the service clones/pulls the webbhalsa/kry-knowledge
# corpus repo on boot to build its search index.
RUN apk add --no-cache git
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
# /app is populated as root above; hand it to the unprivileged runtime user so
# the service (which clones/pulls the corpus repo on boot) can write here
# without hitting EACCES after dropping privileges.
RUN chown -R node:node /app
USER node
EXPOSE 8080
# The search index uses the built-in `node:sqlite`, which is still behind a flag
# on Node 22 (stable only on Node 24+). Without it, `import "node:sqlite"` throws
# at module load and `dist/index.js` never starts listening — defeating the ALB
# grace-period plan where /_health surfaces readiness. Mirror the flag the
# `test`/`kb` npm scripts already pass. Drop this once the runtime moves to Node 24+.
ENV NODE_OPTIONS=--experimental-sqlite
CMD ["node", "dist/index.js"]
