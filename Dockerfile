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
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
