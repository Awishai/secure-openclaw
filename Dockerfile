FROM node:20-slim

WORKDIR /app

# System deps
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    ffmpeg \
    python3 \
    && rm -rf /var/lib/apt/lists/*

# Install CLIs globally as root before user creation
RUN npm install -g @anthropic-ai/claude-code
RUN curl -fsSL https://opencode.ai/install | bash

# Install npm dependencies as root (stays root-owned — Node.js can still read them)
COPY package*.json ./
RUN npm install

# Create non-root user (Claude Code refuses bypassPermissions as root)
# Also grant write access to /app so the gateway can create subdirs (e.g. transcripts) at runtime
RUN useradd -m -s /bin/bash claw && chown claw:claw /app

# Copy only application source as claw (avoids slow chown -R over node_modules)
COPY --chown=claw:claw . .

ENV PATH="/root/.opencode/bin:/root/.local/bin:${PATH}"
ENV HOME=/home/claw

# Git commit SHA — injected by CI/CD at build time
ARG GIT_SHA=dev
ENV GIT_SHA=${GIT_SHA}

# Create workspace and Claude config as the non-root user
USER claw
RUN mkdir -p /home/claw/secure-openclaw/memory && \
    mkdir -p /home/claw/.claude && \
    echo '{}' > /home/claw/.claude/statsig_metadata.json && \
    echo '{"hasCompletedOnboarding":true}' > /home/claw/.claude/settings.json

EXPOSE 4096 4097

CMD ["node", "gateway.js"]
