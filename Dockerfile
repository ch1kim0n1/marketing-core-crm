# One image for the API and the import worker. BC_SERVICE (api or worker) picks the process.
FROM node:24-slim
ENV NODE_ENV=production CI=true
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
USER node
EXPOSE 3001
CMD ["sh", "scripts/railway-start.sh"]
