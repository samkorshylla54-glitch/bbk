FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .
ENV PORT=4000
EXPOSE 4000
CMD ["node","apps/api/server.mjs"]
