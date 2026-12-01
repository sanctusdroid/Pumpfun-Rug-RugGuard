FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json ./
COPY apps/api/package.json ./apps/api/package.json
RUN npm install --workspace apps/api --include-workspace-root
COPY apps/api ./apps/api
RUN npm run build --workspace apps/api

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY apps/api/package.json ./apps/api/package.json
RUN npm install --omit=dev --workspace apps/api --include-workspace-root && npm cache clean --force
COPY --from=build /app/apps/api/dist ./apps/api/dist
USER node
EXPOSE 3001
CMD ["npm", "run", "start", "--workspace", "apps/api"]