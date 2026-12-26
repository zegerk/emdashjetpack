declare namespace Cloudflare {
  interface Env {
    MEDIA: R2Bucket;
    DB: D1Database;
  }
}

type Env = Cloudflare.Env;
