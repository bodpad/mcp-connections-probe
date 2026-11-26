FROM node:22-alpine
WORKDIR /app
COPY server.js insygna.yaml ./
USER node
EXPOSE 8080
CMD ["node", "server.js"]
