# Stage 1: Build the React + Vite app
FROM node:22-alpine AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci

COPY . .

ARG VITE_API_URL=http://localhost:8001
ARG VITE_WS_URL=ws://localhost:8001/ws
ARG VITE_APP_MODE=DEV
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_WS_URL=$VITE_WS_URL
ENV VITE_APP_MODE=$VITE_APP_MODE

RUN npm run build

# Stage 2: Serve static bundle with Nginx
FROM nginx:alpine

COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 80
