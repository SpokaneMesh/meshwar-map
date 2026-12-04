FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev \
 && node -e "for (const m of Object.keys(require('./package.json').dependencies || {})) require.resolve(m)"

COPY . .

EXPOSE 3000

CMD ["node", "server.js"]
