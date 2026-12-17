FROM apify/actor-node:20

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY data ./data
COPY src ./src

CMD ["npm", "start"]
