# Stage: build
FROM node:24.14.1-bookworm-slim@sha256:b506e7321f176aae77317f99d67a24b272c1f09f1d10f1761f2773447d8da26c AS builder

WORKDIR /app
COPY package.json package-lock.json* ./

# Install dependencies
RUN npm ci

# Copy source
COPY . .

# Build static assets
RUN npm run build

# Empty directory for optional TLS certificates (see SSL_* env vars). It is
# owned by the runtime user so a named volume mounted here is writable and
# a generated self-signed certificate survives restarts.
RUN mkdir -p /certs

# Stage: prod
FROM gcr.io/distroless/nodejs24-debian13@sha256:482fabdb0f0353417ab878532bb3bf45df925e3741c285a68038fb138b714cba

LABEL org.opencontainers.image.description="Frontend web app for Ring Intercom Control."

WORKDIR /app

COPY --from=builder --chown=65532:65532 /app/dist ./dist
COPY --chown=65532:65532 server.mjs tls.mjs ./
COPY --from=builder --chown=65532:65532 /certs /certs

ENV NODE_ENV=production
ENV PORT=5173
ENV HTTPS_PORT=8443

# 5173: HTTP. 8443: HTTPS, only when SSL_CERT_PATH/SSL_KEY_PATH, ENABLE_SSL
# or SSL_SELF_SIGNED are set.
EXPOSE 5173 8443
USER nonroot

# Healthy means the server answers. Compose files may override this.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "require('http').get('http://127.0.0.1:'+(process.env.PORT||5173)+'/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]

CMD ["server.mjs"]
