FROM node:22-alpine
WORKDIR /app
COPY server.js default-users.json ./
COPY public ./public
COPY tools ./tools
RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 TZ=Asia/Qatar
USER node
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "--no-warnings", "server.js"]
