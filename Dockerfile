FROM node:22-alpine
WORKDIR /app
COPY package.json brands.json ./
COPY src ./src
COPY public ./public
CMD ["node","src/server.js"]
