# Hatly OTP bridge - server build. Node + Baileys, no ngrok, no Windows launcher.
FROM node:22-bookworm-slim
WORKDIR /srv/app
ENV NODE_ENV=production
COPY app/package.json app/package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY app ./
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENV STATE_DIR=/data
EXPOSE 8080
ENTRYPOINT ["/entrypoint.sh"]
