FROM node:24-slim
WORKDIR /app
COPY package.json server.js db.js policy.js pricing.js maps.js services.js bookings.js ./
COPY scripts ./scripts
COPY public ./public
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DB_PATH=/data/reservations.sqlite BACKUP_DIR=/data/backups TRUST_PROXY=true
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 3000
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
USER node
CMD ["node", "server.js"]
