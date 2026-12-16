# The agent image as an agent's Cloudflare Container runs it: the normal agent image, plus the
# cf-workspace-server that the container starts with (cf-workspace-start.sh). It restores /workspace,
# which starts empty there, then runs gamut-start (../objects/cloudflare-agent.ts). `npm run deploy:cf` builds the
# normal image under this tag first.
ARG AGENT_IMAGE=superagent-container:linux-amd64
FROM ${AGENT_IMAGE}

COPY --chown=claude:claude cf-workspace-server.mjs cf-workspace-service.mjs workspace-restore.mjs workspace-scan.mjs workspace-pack.mjs cold-files.mjs /opt/gamut/cloudflare/

# Container.start() cannot pick a user, so the image starts as root: cf-workspace-start.sh leaves
# its mount helper as root, and gamut-start opens /dev/fuse for FUSE mounts, then drops to claude.
USER root

# Files that a start leaves in R2 show in /workspace through a mount (cold-files.mjs). rclone, run
# by claude, serves them to every user, as the kernel reads them as root for the overlay that
# cf-workspace-start.sh lays over them.
COPY --chmod=0755 cf-workspace-start.sh /opt/gamut/cloudflare/
RUN echo user_allow_other >> /etc/fuse.conf && \
    install -d -o claude -g claude /var/lib/gamut/cold /var/lib/gamut/cold/files /var/lib/gamut/cold/local /var/lib/gamut/cold/work
