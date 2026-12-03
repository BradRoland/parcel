FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && mkdir -p /state /completed && chown node:node /state /completed
COPY *.mjs ./
COPY public/ public/
ENV BIND_HOST=0.0.0.0 PORT=8780 DATA_DIR=/state PARCEL_ROOT=/completed
USER node
EXPOSE 8780
CMD ["node","server.mjs"]

