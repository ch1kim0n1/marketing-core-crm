# One image for the API and the import worker. Railway sets the start command per service.
FROM node:24-slim
ENV NODE_ENV=production CI=true
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
USER node
EXPOSE 3001
CMD ["node", "apps/api/src/main.ts"]
