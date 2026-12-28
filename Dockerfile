FROM node:24-alpine
WORKDIR /app
COPY . .
ENV PORT=4000
EXPOSE 4000
CMD ["node","apps/api/server.mjs"]
