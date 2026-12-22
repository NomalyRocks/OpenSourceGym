# Production MongoDB application user

The API authenticates against `opengym` with `MONGO_APP_USER` and
`MONGO_APP_PASSWORD`. Its `readWrite` role covers the application's data,
collection and index operations, including startup repairs and replacing
indexes whose definitions have changed. The readiness check uses MongoDB
`ping`. Root credentials remain in the Mongo service for initialization,
health checks and backups.

Set both application credentials in the production `.env`. Use a URL-safe
username and generate a password with `openssl rand -hex 32`. The production
Compose file initializes the user automatically on a new Mongo volume.

For an existing volume, run this once against the running production Mongo
service before recreating the API. Run it from the same directory and Compose
project used for deployment.

```bash
docker compose -f docker-compose.prod.yml run --rm --no-deps \
  --entrypoint mongosh mongo --host mongo --quiet --eval '
  db.getSiblingDB("admin").auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD);
  load("/docker-entrypoint-initdb.d/init-app-user.js");
'
```

The script creates the account if absent. For an existing application account,
use its matching password and verify its only role is `readWrite` on
`opengym`. After the command succeeds, recreate the API and check its readiness.
