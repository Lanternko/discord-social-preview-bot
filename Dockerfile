FROM mcr.microsoft.com/playwright:v1.59.1-noble

WORKDIR /app

COPY package.json package-lock.json ./
RUN ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci --omit=dev

COPY src ./src
COPY scripts/setup-memory-model.js ./scripts/
ARG INSTALL_MEMORY_MODEL=true
RUN if [ "$INSTALL_MEMORY_MODEL" = true ]; then npm run memory:setup; fi

CMD ["node", "src/index.js"]
