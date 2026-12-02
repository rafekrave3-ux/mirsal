FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY . .
ENV NODE_ENV=production PORT=3000 STORAGE_DRIVER=local DATA_DIR=/app/data
EXPOSE 3000
CMD ["node", "server.js"]
