# Docker runtime

See [RECOVERY.md](RECOVERY.md) for the optional persistent, non-root Enterprise maintenance workflow. Corporate root CAs for the shared runtime stage belong in [certs/](certs/README.md).

## Documents live editing

The full-app Compose files keep collaboration in the optional `documents-collab` profile. Set `DOCUMENTS_COLLAB_MODE=external`, `DOCUMENTS_COLLAB_URL` to the public WebSocket URL and `DOCUMENTS_COLLAB_ALLOWED_ORIGINS` to the exact browser origin. Give both services the same persistent `DOCUMENTS_COLLAB_JWT_SECRET_V2`. Use a private upstream and preserve the query string when proxying WebSocket upgrades. See the [Documents deployment guide](https://github.com/open-mercato/open-mercato/blob/main/packages/documents/README.md#run-a-separate-server).
